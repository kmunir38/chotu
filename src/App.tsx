import { useEffect, useState, type FormEvent } from "react";
import { api, setCsrf, type Session } from "./api";
import { Workspace } from "./Workspace";

export function App() {
  const [session, setSession] = useState<Session | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const expired = () => { setCsrf(""); setSession(null); };
    window.addEventListener("crw:session-expired", expired);
    return () => window.removeEventListener("crw:session-expired", expired);
  }, []);

  useEffect(() => {
    api<Session>("/api/auth/session")
      .then(result => { setCsrf(result.csrfToken); setSession(result); })
      .catch(() => setSession(null))
      .finally(() => setLoading(false));
  }, []);

  if (loading) return <div className="center"><div className="spinner" />Connecting to workspace…</div>;
  if (!session) return <Login done={result => { setCsrf(result.csrfToken); setSession(result); }} />;
  if (!session.fullyAuthenticated) return <TotpSetup session={session} done={result => { setCsrf(result.csrfToken); setSession(result); }} />;
  return <Workspace session={session} logout={() => setSession(null)} />;
}

function Login({ done }: { done: (session: Session) => void }) {
  const [username, setUsername] = useState("admin");
  const [password, setPassword] = useState("");
  const [secondFactor, setSecondFactor] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try { done(await api<Session>("/api/auth/login", { method: "POST", body: JSON.stringify({ username, password, secondFactor: secondFactor || undefined }) })); }
    catch (problem) { setError((problem as Error).message); }
    finally { setBusy(false); }
  }

  return <main className="login-page"><section className="login-card"><div className="brand-mark">C</div><p className="eyebrow">PRIVATE CONTROL PLANE</p><h1>Chotu</h1><p className="muted">Your projects and Claude coding sessions, available securely from anywhere.</p><form className="stack" onSubmit={submit}><label>Username<input autoComplete="username" value={username} onChange={event => setUsername(event.target.value)} /></label><label>Password<input type="password" autoComplete="current-password" value={password} onChange={event => setPassword(event.target.value)} /></label><label>Authenticator or recovery code <span className="optional">if enabled</span><input autoComplete="one-time-code" value={secondFactor} onChange={event => setSecondFactor(event.target.value)} /></label>{error && <div className="error" role="alert">{error}</div>}<button className="primary" disabled={busy}>{busy ? "Signing in…" : "Sign in"}</button></form></section></main>;
}

function TotpSetup({ session, done }: { session: Session; done: (session: Session) => void }) {
  const [enrollment, setEnrollment] = useState<{ qrDataUrl: string; secret: string } | null>(null);
  const [token, setToken] = useState("");
  const [codes, setCodes] = useState<string[]>([]);
  const [error, setError] = useState("");

  useEffect(() => {
    api<{ qrDataUrl: string; secret: string }>("/api/auth/totp/enroll", { method: "POST" }).then(setEnrollment).catch(problem => setError(problem.message));
  }, []);

  async function verify(event: FormEvent) {
    event.preventDefault();
    try { setCodes((await api<{ recoveryCodes: string[] }>("/api/auth/totp/verify", { method: "POST", body: JSON.stringify({ token }) })).recoveryCodes); }
    catch (problem) { setError((problem as Error).message); }
  }

  if (codes.length) return <main className="login-page"><section className="login-card wide"><h1>Save your recovery codes</h1><p className="muted">Each code works once. Store them somewhere separate from this server.</p><div className="recovery-grid">{codes.map(code => <code key={code}>{code}</code>)}</div><button className="primary" onClick={() => done({ ...session, fullyAuthenticated: true, totpEnabled: true })}>I saved them</button></section></main>;
  return <main className="login-page"><section className="login-card"><p className="eyebrow">SECURITY SETUP</p><h1>Connect an authenticator</h1><p className="muted">Scan the code with your TOTP application.</p>{enrollment && <><img className="qr" src={enrollment.qrDataUrl} alt="Authenticator QR code" /><code className="secret">{enrollment.secret}</code></>}<form className="stack" onSubmit={verify}><label>Six-digit code<input inputMode="numeric" autoComplete="one-time-code" value={token} onChange={event => setToken(event.target.value)} /></label>{error && <div className="error" role="alert">{error}</div>}<button className="primary" disabled={!enrollment}>Verify and enable</button></form></section></main>;
}
