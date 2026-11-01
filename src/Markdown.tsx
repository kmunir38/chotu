import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";

export function Markdown({ text }: { text: string }) {
  return <div className="markdown"><ReactMarkdown remarkPlugins={[remarkGfm]} skipHtml components={{
    a: ({ children, href }) => <a href={href} target="_blank" rel="noreferrer">{children}</a>,
    // Remote images can leak private conversation context through their URLs.
    img: ({ alt }) => <span>{alt || "Image"}</span>,
  }}>{text}</ReactMarkdown></div>;
}
