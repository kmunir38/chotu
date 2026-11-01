// Read-only product audit plus mutations in an isolated temporary database/project.
import assert from "node:assert/strict";
import express from "express";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, writeFile, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { AppDatabase } from "../server/db/database.js";
import { loadConfig } from "../server/config.js";
import { AuthService } from "../server/auth/service.js";
import { ProjectRegistry } from "../server/projects/registry.js";
import { TaskService } from "../server/services/tasks.js";
import { WorkspaceService } from "../server/services/workspace.js";
import { EventHub } from "../server/services/event-hub.js";
import { createApp } from "../server/app.js";
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
const root = await mkdtemp(path.join(tmpdir(), "crw-scale-audit-")), projectRoot = path.join(root, "project"); await mkdir(projectRoot);
const password = randomBytes(24).toString("hex");
const config = loadConfig({ SESSION_SECRET: randomBytes(32).toString("hex"), APP_ENCRYPTION_KEY: randomBytes(32).toString("hex"), APP_PASSWORD: password, REQUIRE_TOTP: "false", ALLOWED_PROJECT_ROOTS: root, DATABASE_PATH: path.join(root, "test.sqlite"), UPLOAD_DIR: path.join(root, "uploads") });
const history = { thread: { id: "history-thread", turns: Array.from({length:200}, (_,i)=>({id:`turn-${i}`,status:"completed",items:[{id:`u-${i}`,type:"userMessage",content:[{type:"text",text:`Task ${i+1}: Improve project navigation and keep existing behavior.`}]},{id:`a-${i}`,type:"agentMessage",text:`### Task ${i+1} completed\n\nUpdated the **navigation** and verified it.\n\n- Improved keyboard access\n- Tests passed\n\n\`\`\`ts\nconst task = ${i+1};\n\`\`\``}]})) } };
class FixtureCodex extends EventEmitter {
 status="ready"; failSend=false; next=0; steers=0; responses:any[]=[];
 async start() {} respond(id:any,result:any) {this.responses.push({id,result});} respondError() {}
 async request(method:string,p:any):Promise<any>{
  if(method==="model/list")return{data:[{id:"fixture",model:"fixture",displayName:"Audit fixture model",isDefault:true,defaultReasoningEffort:"medium",supportedReasoningEfforts:[{reasoningEffort:"low"},{reasoningEffort:"medium"},{reasoningEffort:"high"}]}],nextCursor:null};
  if(method==="account/rateLimits/read")return{rateLimits:{primary:{usedPercent:29,windowDurationMins:300,resetsAt:Math.floor(Date.now()/1000)+3600},secondary:{usedPercent:14,windowDurationMins:10080,resetsAt:Math.floor(Date.now()/1000)+86400}}};
  if(method==="thread/start")return{thread:{id:`new-thread-${++this.next}`},model:"fixture",reasoningEffort:"medium"};
  if(method==="thread/resume"||method==="thread/archive"||method==="thread/unarchive")return{thread:{id:p.threadId}};
  if(method==="thread/turns/list"){
   const turns=p.threadId==="history-thread"?history.thread.turns:[];const offset=Number(p.cursor??0),descending=[...turns].reverse(),data=descending.slice(offset,offset+p.limit);
   return{data,nextCursor:offset+data.length<descending.length?String(offset+data.length):null,backwardsCursor:null};
  }
  if(method==="thread/items/list")return{data:[],nextCursor:null,backwardsCursor:null};
  if(method==="thread/read")return p.threadId==="history-thread"?history:{thread:{id:p.threadId,turns:[]}};
  if(method==="turn/start"){
   if(this.failSend)throw new Error("Simulated provider outage");
   const turn={id:`active-${++this.next}`,status:"inProgress"};
   this.emit("notification",{method:"turn/started",params:{threadId:p.threadId,turn}});return{turn};
  }
  if(method==="turn/steer"){this.steers++;return{turnId:p.expectedTurnId};}
  return{};
 }
}
const db=new AppDatabase(config.databasePath),auth=new AuthService(db,config);await auth.bootstrap();
const projects=new ProjectRegistry(db,[root]);await projects.initialize(JSON.stringify([{slug:"audit-project",displayName:"Product workspace",rootPath:projectRoot}]));
const events=new EventHub(),codex=new FixtureCodex(),tasks=new TaskService(db,projects,events,config),workspace=new WorkspaceService(db,projects,codex as any,events,tasks);await workspace.initialize();
const project=projects.list()[0]!;
const primary=await workspace.createConversation(project.id,"Navigation improvements",undefined,undefined);
db.run("UPDATE conversations SET codex_thread_id=? WHERE id=?","history-thread",primary.id);
for(let i=1;i<=119;i++)await workspace.createConversation(project.id,`Project task ${String(i).padStart(3,"0")}`,undefined,undefined);
const app=createApp({config,db,auth,projects,workspace,events});app.use(express.static("dist/client"));app.use((req,res)=>res.sendFile(path.resolve("dist/client/index.html")));
const server=app.listen(0,"127.0.0.1");await new Promise(resolve=>server.once("listening",resolve));
const browser=await chromium.launch({headless:true});const page=await browser.newPage({viewport:{width:1440,height:1000}});page.setDefaultTimeout(15000);
const findings:any[]=[];const errors:string[]=[];page.on("pageerror",(e:Error)=>errors.push(e.message));
const origin=`http://127.0.0.1:${(server.address() as any).port}`;
const screenshot=async(name:string)=>page.screenshot({path:`data/scale-audit/${name}.png`,animations:"disabled"});
const result=(id:string,data:any)=>{findings.push({id,...data});console.log(JSON.stringify({id,...data}));};
await mkdir("data/scale-audit",{recursive:true});
try{
 const live=await browser.newPage({ignoreHTTPSErrors:true});await live.goto("https://127.0.0.1");await live.getByRole("button",{name:"Sign in",exact:true}).waitFor();await live.screenshot({path:"data/scale-audit/live-login.png"});await live.close();
 await page.goto(origin);await page.getByLabel("Password",{exact:true}).fill(password);await page.getByRole("button",{name:"Sign in",exact:true}).click();
 const search=page.getByRole("searchbox",{name:"Search conversations"});await search.fill("Navigation improvements");
 await page.getByRole("button",{name:/^Navigation improvements/}).click();await page.locator(".feed-card").nth(99).waitFor();
 result("large-conversation",{conversationRows:await page.locator(".thread-row").count(),renderedCards:await page.locator(".feed-card").count(),domNodes:await page.locator("*").count(),searchInputs:await page.getByRole("searchbox").count(),url: new URL(page.url()).pathname});await screenshot("desktop-long-conversation");
 const message=page.getByRole("textbox",{name:"Message Codex"});await message.fill("An unsent draft that should survive a refresh");await page.reload();await page.getByRole("heading",{name:"Navigation improvements"}).waitFor();
 result("draft-reload",{draftAfterReload:await message.inputValue(),conversationRestored:true});
 await page.getByRole("button",{name:/New project/}).click();await page.getByRole("dialog").waitFor();const focuses=[];
 for(let i=0;i<7;i++){await page.keyboard.press("Tab");focuses.push(await page.evaluate(()=>({text:document.activeElement?.textContent?.slice(0,60),insideDialog:Boolean(document.activeElement?.closest('[role="dialog"]'))})));}
 result("project-modal",{focusEscapes:focuses.some(x=>!x.insideDialog),focuses});await screenshot("new-project-modal");await page.keyboard.press("Escape");await page.getByRole("dialog").waitFor({state:"detached"});
 await page.getByRole("button",{name:/New project/}).click();await page.getByRole("dialog").waitFor();
 await page.getByLabel("Project name",{exact:true}).fill("Fresh project");await page.getByRole("button",{name:"Create project",exact:true}).click();await page.getByRole("dialog").waitFor({state:"detached"});
 const created=projects.list().find(x=>x.slug==="fresh-project")!;let hasGit=true;try{await access(path.join(created.rootPath,".git"));}catch{hasGit=false;}
 result("new-project-defaults",{hasGit,projectType:created.projectType,cleanDirectory:!hasGit});await screenshot("fresh-project");
 await page.getByLabel("Active project").selectOption(project.id);await search.fill("Navigation improvements");await page.getByRole("button",{name:/^Navigation improvements/}).click();
 codex.failSend=true;await message.fill("Inspect this attachment");await page.locator('input[type="file"]').setInputFiles({name:"audit-note.txt",mimeType:"text/plain",buffer:Buffer.from("An attachment for the isolated browser audit.")});
 await page.getByRole("button",{name:"Send ↑"}).click();await page.getByRole("alert").waitFor();const first=db.get<{n:number}>("SELECT count(*) n FROM attachments WHERE conversation_id=?",primary.id)!.n;
 await page.getByRole("alert").click();await page.getByRole("button",{name:"Send ↑"}).click();await page.getByRole("alert").waitFor();const second=db.get<{n:number}>("SELECT count(*) n FROM attachments WHERE conversation_id=?",primary.id)!.n;
 result("failed-send-upload-retry",{attachmentsAfterFirstFailure:first,attachmentsAfterRetry:second,draftPreserved:await message.inputValue(),selectedFiles:await page.locator(".file-chip").count()});await page.getByRole("alert").click();codex.failSend=false;
 await page.getByRole("button",{name:"Send ↑"}).click();await page.getByRole("button",{name:"Stop",exact:true}).waitFor();await message.fill("Please change direction while you work");
 const steerControls=await page.getByRole("button",{name:/queue|steer/i}).allTextContents();await page.getByRole("button",{name:"Steer now ↑",exact:true}).click();await message.fill("Then document the keyboard behavior");await page.getByRole("button",{name:"Queue next",exact:true}).click();await page.getByText("Then document the keyboard behavior",{exact:true}).waitFor();
 result("active-turn-controls",{steerControls,steerCalls:codex.steers,queuedMessages:workspace.listQueuedMessages(primary.id).length});
 const turnId=workspace.getConversation(primary.id)!.activeTurnId!;
 const policyDecision={acceptWithExecpolicyAmendment:{execpolicy_amendment:["node","verify.js"]}};
 codex.emit("serverRequest",{id:1,method:"item/commandExecution/requestApproval",params:{threadId:"history-thread",turnId,command:"node verify.js",cwd:projectRoot,availableDecisions:["accept",policyDecision,"cancel"]}});
 await page.getByRole("button",{name:"Allow once",exact:true}).waitFor();
 result("approval-decisions",{protocolAllows:["accept","acceptWithExecpolicyAmendment","cancel"],uiButtons:await page.locator(".approval-actions button").allTextContents()});await screenshot("approval-options");
 await page.getByRole("button",{name:"Allow matching commands",exact:true}).click();
 assert.deepEqual(codex.responses.at(-1),{id:1,result:{decision:policyDecision}});
 codex.emit("serverRequest",{id:2,method:"item/commandExecution/requestApproval",params:{threadId:"history-thread",turnId,command:"node final-check.js",cwd:projectRoot,availableDecisions:["accept","cancel"]}});
 await page.getByRole("button",{name:"Allow once",exact:true}).waitFor();
 // Switch away: the global attention inbox keeps the approval discoverable.
 await search.fill("Project task 001");
 await page.getByRole("button",{name:/^Project task 001/}).click();
 await page.getByRole("button",{name:"1 items need attention"}).click();const attention=page.getByRole("dialog",{name:"Needs your attention"});await attention.waitFor();
 result("approval-discovery",{pendingApprovalsInBackend:workspace.listApprovals().length,visibleApprovalCards:await attention.locator(".approval-card").count(),urlAfterSwitch:new URL(page.url()).pathname});await attention.getByRole("button",{name:"Close dialog"}).click();
 // Render documented item types and check which survive the UI adapter.
 const selected=workspace.listConversations(project.id).find(c=>c.title==="Project task 001")!;
 for(const item of [{id:"web-audit",type:"webSearch",status:"completed",action:{type:"search",query:"Audit search"}},{id:"mcp-audit",type:"mcpToolCall",server:"audit",tool:"inspect",status:"completed",arguments:{},result:{content:[{type:"text",text:"Audit result"}]}},{id:"agent-audit",type:"collabAgentToolCall",tool:"spawnAgent",status:"completed",senderThreadId:"history-thread",receiverThreadIds:["child"],agentsStates:{}}])events.publish("codex.event",{conversationId:selected.id,method:"item/completed",params:{turnId:"audit",item}});
 await page.waitForTimeout(150);result("tool-visibility",{sentTypes:["webSearch","mcpToolCall","collabAgentToolCall"],visibleCards:await page.locator(".feed-card").count()});
 page.once("dialog",(dialog:any)=>dialog.accept());await page.getByRole("button",{name:`Archive ${selected.title}`,exact:true}).click();await page.getByRole("button",{name:"Archive",exact:true}).click();await page.getByRole("button",{name:`Restore ${selected.title}`,exact:true}).waitFor();
 result("archive-recovery",{backendStatus:workspace.getConversation(selected.id)?.status,restoreButtons:await page.getByRole("button",{name:/restore/i}).count()});await page.getByRole("button",{name:`Restore ${selected.title}`,exact:true}).click();
 // Simulate reduced mobile viewport space; this is not a physical keyboard test.
 await page.getByLabel("Active project").selectOption(project.id);await search.fill("Navigation improvements");await page.getByRole("button",{name:/^Navigation improvements/}).click();
 for(const size of [{width:390,height:844},{width:390,height:500},{width:320,height:568}]){
  await page.setViewportSize(size);await page.waitForTimeout(250);const geometry=await page.evaluate(()=>{const feed=document.querySelector(".feed")!.getBoundingClientRect();return{viewportHeight:innerHeight,feedHeight:feed.height,overflow:document.documentElement.scrollWidth>innerWidth};});result("mobile-layout",{...size,...geometry});await screenshot(`mobile-${size.width}-${size.height}`);
 }
 // Ten global SSE clients fit; an eleventh is rejected even for the same account.
 const cookie=(await page.context().cookies(origin)).map((c:any)=>`${c.name}=${c.value}`).join("; ");
 const aborters:AbortController[]=[],sse:number[]=[];
 try{for(let i=0;i<10;i++){const a=new AbortController();aborters.push(a);const r=await fetch(origin+'/api/events',{headers:{cookie},signal:AbortSignal.any([a.signal,AbortSignal.timeout(5000)])});sse.push(r.status);}}finally{aborters.forEach(a=>a.abort());}
 result("sse-cap",{extraClientStatuses:sse,existingBrowserClient:1});
 result("runtime-errors",{errors});
 await writeFile("data/scale-audit/browser-findings.json",JSON.stringify({at:new Date().toISOString(),method:"Live sign-in plus current UI on isolated real Express/SQLite services with deterministic Codex metadata/history",findings},null,2));
}finally{await browser.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));await tasks.shutdown();db.close();}
