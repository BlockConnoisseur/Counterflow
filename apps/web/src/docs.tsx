import {
  createElement,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  ArrowLeft,
  ArrowRight,
  BookOpen,
  Check,
  Copy,
  Search,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { navigate } from "./state.tsx";
import { Select } from "./effects.tsx";
import { Empty, PageHeader } from "./ui.tsx";
import "./docs.css";
import handbook from "./content/handbook.json";

type DocNode = {
  type: string;
  value?: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: DocNode[];
};
type CompiledDoc = { text: string; tree: DocNode };
const sources = handbook as Record<string, CompiledDoc>;
const groups = [
  {
    name: "Start here",
    topics: [
      ["overview", "What is Counterflow?"],
      ["quick-start", "Your first session"],
      ["wallets", "Connect a wallet"],
      ["turnkey", "Turnkey wallets"],
    ],
  },
  {
    name: "Use Counterflow",
    topics: [
      ["vault", "Protected vault"],
      ["launch", "Launch a token"],
      ["trading", "Buy and sell"],
      ["graduation", "Curve and graduation"],
      ["creator-rewards", "Creator claims"],
      ["holder-rewards", "Holder rewards"],
      ["portfolio", "Portfolio"],
      ["explorer", "Transaction receipts"],
    ],
  },
  {
    name: "Understand the protocol",
    topics: [
      ["security", "Security and limits"],
      ["architecture", "Architecture"],
      ["indexer", "Data and indexing"],
      ["api", "API reference"],
    ],
  },
  {
    name: "Build and operate",
    topics: [
      ["local-development", "Local development"],
      ["native-runtime", "Native runtime"],
      ["testing", "Testing and evidence"],
      ["troubleshooting", "Troubleshooting"],
      ["deployment", "Deployment requirements"],
      ["glossary", "Glossary"],
    ],
  },
];
const topics = groups.flatMap((group) =>
  group.topics.map(([id, title]) => ({
    id,
    title,
    group: group.name,
    body: sources[id]?.text ?? "",
    tree: sources[id]?.tree,
  })),
);
const slug = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, "")
    .trim()
    .replace(/\s+/g, "-");
function CodeBlock({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLPreElement>(null),
    [copied, setCopied] = useState(false);
  useEffect(() => {
    if (copied) {
      const timer = setTimeout(() => setCopied(false), 1800);
      return () => clearTimeout(timer);
    }
  }, [copied]);
  return (
    <div className="docs-code">
      <button
        type="button"
        className="icon-button"
        aria-label={copied ? "Code copied" : "Copy code"}
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(ref.current?.textContent ?? "");
            setCopied(true);
            toast.success("Code copied");
          } catch {
            toast.error("Could not copy code", {
              description:
                "Allow clipboard access or select the code manually.",
            });
          }
        }}
      >
        {copied ? <Check size={16} /> : <Copy size={16} />}
      </button>
      <pre ref={ref} tabIndex={0}>
        {children}
      </pre>
    </div>
  );
}

const allowedTags = new Set([
  "p",
  "ul",
  "ol",
  "li",
  "strong",
  "em",
  "del",
  "blockquote",
  "hr",
  "br",
  "code",
  "thead",
  "tbody",
  "tr",
  "th",
  "td",
  "h4",
  "h5",
  "h6",
  "span",
]);
const nodeText = (node: DocNode): string =>
  node.value ?? node.children?.map(nodeText).join("") ?? "";
function renderDoc(
  node: DocNode,
  link: (href: string) => string | undefined,
  key = 0,
): ReactNode {
  if (node.type === "text") return node.value;
  if (node.type === "root")
    return node.children?.map((child, index) => renderDoc(child, link, index));
  if (node.type !== "element") return null;
  const children = node.children?.map((child, index) =>
    renderDoc(child, link, index),
  );
  const tag = node.tagName,
    props = node.properties ?? {};
  if (tag === "h1")
    return (
      <h2 key={key} className="handbook-title">
        {children}
      </h2>
    );
  if (tag === "h2")
    return (
      <h3 key={key} id={"doc-" + slug(nodeText(node))}>
        {children}
      </h3>
    );
  if (tag === "h3") return <h4 key={key}>{children}</h4>;
  if (tag === "pre") return <CodeBlock key={key}>{children}</CodeBlock>;
  if (tag === "table")
    return (
      <div key={key} className="table-frame" tabIndex={0}>
        <table>{children}</table>
      </div>
    );
  if (tag === "a") {
    const href = link(String(props.href ?? ""));
    return href ? (
      <a
        key={key}
        href={href}
        {...(/^https?:\/\//.test(href)
          ? { target: "_blank", rel: "noopener noreferrer" }
          : {})}
      >
        {children}
      </a>
    ) : (
      <span key={key}>{children}</span>
    );
  }
  if (!tag || !allowedTags.has(tag)) return null;
  return createElement(
    tag,
    {
      key,
      ...(tag === "ol" && typeof props.start === "number"
        ? { start: props.start }
        : {}),
    },
    children,
  );
}

export function Docs({ search }: { search: string }) {
  const requested = new URLSearchParams(search).get("topic") ?? "overview";
  const topic = topics.find((item) => item.id === requested);
  const [query, setQuery] = useState("");
  const article = useRef<HTMLElement>(null),
    prior = useRef(requested);
  const found = useMemo(
    () =>
      topics.filter((item) =>
        [item.title, item.body]
          .join(" ")
          .toLowerCase()
          .includes(query.trim().toLowerCase()),
      ),
    [query],
  );
  const headings = (topic?.tree?.children ?? [])
    .filter((node) => node.tagName === "h2")
    .map(nodeText);
  const index = topics.findIndex((item) => item.id === requested);
  useEffect(() => {
    document.title =
      (topic?.title ?? "Topic not found") + " · Docs | Counterflow";
    if (prior.current !== requested) {
      prior.current = requested;
      article.current?.focus({ preventScroll: true });
      article.current?.scrollIntoView({ block: "start" });
    }
  }, [requested, topic?.title]);
  function topicLink(href: string) {
    return /^(?:https?:\/\/|\/(?!\/)|#)/.test(href) ? href : undefined;
  }
  useEffect(() => {
    const section = new URLSearchParams(search).get("section");
    if (section)
      document
        .getElementById("doc-" + section)
        ?.scrollIntoView({ block: "start" });
  }, [search]);
  return (
    <div className="page-wrap documentation">
      <PageHeader
        title="Documentation"
        description="From your first wallet connection to the details of native settlement."
      />
      <div className="handbook-layout">
        <aside
          className="handbook-sidebar"
          aria-label="Documentation navigation"
        >
          <label className="search-box">
            <Search size={17} aria-hidden="true" />
            <input
              type="search"
              aria-label="Search documentation"
              placeholder="Search the handbook"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
            {query && (
              <button
                type="button"
                className="icon-button"
                aria-label="Clear documentation search"
                onClick={() => setQuery("")}
              >
                <X size={16} />
              </button>
            )}
          </label>
          <div className="handbook-mobile-topics">
            <Select
              label="Documentation topic"
              value={requested}
              options={found.map((item) => ({
                value: item.id,
                label: item.title,
              }))}
              onChange={(id) => navigate("/docs?topic=" + id)}
            />
          </div>
          {query && (
            <p className="small muted" role="status">
              {found.length}{" "}
              {found.length === 1 ? "topic matches" : "topics match"}
            </p>
          )}
          <nav
            className={"handbook-topics" + (query ? " searching" : "")}
            aria-label="Handbook topics"
          >
            {groups.map((group) => {
              const visible = found.filter((item) => item.group === group.name);
              return visible.length ? (
                <div key={group.name}>
                  <h2>{group.name}</h2>
                  {visible.map((item) => (
                    <a
                      key={item.id}
                      href={"/docs?topic=" + item.id}
                      aria-current={requested === item.id ? "page" : undefined}
                    >
                      {item.title}
                    </a>
                  ))}
                </div>
              ) : null;
            })}
            {!found.length && (
              <Empty title="No matching topics">
                Try a term such as fees, wallet, claim or nonce.
              </Empty>
            )}
          </nav>
        </aside>
        <article
          ref={article}
          tabIndex={-1}
          className="panel handbook-article"
          aria-label={topic?.title ?? "Topic not found"}
        >
          {topic ? (
            <>
              <div className="handbook-meta">
                <span>
                  <BookOpen size={15} aria-hidden="true" />
                  {topic.group}
                </span>
                <span>
                  {Math.max(1, Math.ceil(topic.body.split(/\s+/).length / 220))}{" "}
                  min read
                </span>
              </div>
              <div className="handbook-prose">
                {topic.tree && renderDoc(topic.tree, topicLink)}
              </div>
              <nav
                className="handbook-pagination"
                aria-label="Next documentation topic"
              >
                {index > 0 ? (
                  <a href={"/docs?topic=" + topics[index - 1].id}>
                    <ArrowLeft size={17} />
                    <span>
                      <small>Previous</small>
                      {topics[index - 1].title}
                    </span>
                  </a>
                ) : (
                  <span />
                )}
                {index < topics.length - 1 && (
                  <a href={"/docs?topic=" + topics[index + 1].id}>
                    <span>
                      <small>Next</small>
                      {topics[index + 1].title}
                    </span>
                    <ArrowRight size={17} />
                  </a>
                )}
              </nav>
            </>
          ) : (
            <>
              <Empty title="This documentation topic was not found">
                Choose a topic from the handbook or start with the overview.
              </Empty>
              <a className="button button-secondary" href="/docs">
                Open the overview
              </a>
            </>
          )}
        </article>
        {!!headings.length && (
          <nav className="handbook-contents" aria-label="On this page">
            <h2>On this page</h2>
            {headings.map((heading) => (
              <a key={heading} href={"#doc-" + slug(heading)}>
                {heading}
              </a>
            ))}
          </nav>
        )}
      </div>
    </div>
  );
}
