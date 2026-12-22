import { safeFetch } from "./url-safety";
import TurndownService from "turndown";
import { rootLogger } from "../../logger";

const log = rootLogger.child({ name: "web-fetch" });

const DEFAULT_MAX_CHARS = 12000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

async function readCappedText(response: Response, maxBytes: number = MAX_RESPONSE_BYTES): Promise<string> {
  const body = response.body;
  if (!body) return "";

  const reader = body.getReader();
  const decoder = new TextDecoder();
  let result = "";

  try {
    while (result.length < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      result += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.cancel();
  }

  return result.slice(0, maxBytes);
}

const UNESCAPED_PIPE = /(?<!\\)\|/;

function markdownTables(service: TurndownService): void {
  service.addRule("tableCell", {
    filter: ["th", "td"],
    replacement: (content, node) => {
      const cell = ` ${content.trim().replace(/\s*\n\s*/g, " ").replaceAll("|", "\\|")} |`;
      return node.previousElementSibling ? cell : `|${cell}`;
    },
  });
  service.addRule("tableRow", {
    filter: "tr",
    replacement: (content) => `\n${content}`,
  });
  service.addRule("tableSection", {
    filter: ["thead", "tbody", "tfoot"],
    replacement: (content) => content,
  });
  service.addRule("table", {
    filter: "table",
    replacement: (content) => {
      const [header, ...rows] = content.trim().split("\n");
      if (!header) {
        return "";
      }
      const columns = header.split(UNESCAPED_PIPE).length - 2;
      const separator = `|${" --- |".repeat(columns)}`;
      return `\n\n${[header, separator, ...rows].join("\n")}\n\n`;
    },
  });
}

const turndownService = new TurndownService({
  headingStyle: "atx",
  codeBlockStyle: "fenced",
});

turndownService.use(markdownTables);

const htmlTextDecoder = new TurndownService();
htmlTextDecoder.escape = (text) => text;

function decodeHtmlText(text: string): string {
  return htmlTextDecoder.turndown(text).trim();
}

export type WebFetchResult = {
  url: string;
  content: string;
  title?: string;
  description?: string;
  truncated: boolean;
  success: boolean;
  error?: string;
  contentType?: string | null;
};

function parseHtml(html: string): {
  title?: string;
  description?: string;
  cleanedHtml: string;
} {
  let title = "";
  let metaDescription: string | null = null;
  let ogDescription: string | null = null;

  const cleanedHtml = new HTMLRewriter()
    .on("title", { text: (chunk) => { title += chunk.text; } })
    .on('meta[name="description"]', { element: (el) => { metaDescription ??= el.getAttribute("content"); } })
    .on('meta[property="og:description"]', { element: (el) => { ogDescription ??= el.getAttribute("content"); } })
    .on("script, style, noscript", { element: (el) => { el.remove(); } })
    .transform(html);

  const decodedTitle = decodeHtmlText(title);
  const description = decodeHtmlText(metaDescription ?? ogDescription ?? "");
  return {
    cleanedHtml,
    ...(decodedTitle && { title: decodedTitle }),
    ...(description && { description }),
  };
}

function convertToMarkdown(html: string): string | null {
  try {
    return turndownService.turndown(html);
  } catch (err) {
    log.warn({ err }, "Markdown conversion failed");
    return null;
  }
}

export async function fetchWebContent(
  url: string,
  maxChars = DEFAULT_MAX_CHARS,
): Promise<WebFetchResult> {
  let response;
  try {
    response = await safeFetch(url, {
      headers: { "User-Agent": "xinity-ai-gateway" },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unknown error";
    log.warn({ url, message }, "Fetch failed");
    return {
      url,
      content: "",
      success: false,
      error: message,
      truncated: false,
    };
  }

  if (!response.ok) {
    const message = `Fetch failed: ${response.status}`;
    log.warn({ url, status: response.status }, message);
    return {
      url,
      content: "",
      success: false,
      error: message,
      truncated: false,
    };
  }

  const contentType = response.headers.get("Content-Type");
  const isHtml =
    contentType &&
    (contentType.includes("text/html") ||
      contentType.includes("application/xhtml") ||
      contentType.includes("application/xml"));

  if (!isHtml) {
    const text = await readCappedText(response, maxChars);
    const truncated = text.length >= maxChars;
    return {
      url,
      content: text.slice(0, maxChars),
      truncated,
      success: true,
      contentType,
    };
  }

  const text = await readCappedText(response);

  const { title, description, cleanedHtml } = parseHtml(text);

  const markdown = convertToMarkdown(cleanedHtml);

  if (!markdown || markdown.trim().length === 0) {
    return {
      url,
      content: "",
      success: false,
      error: "No content extracted",
      truncated: false,
    };
  }

  const truncated = markdown.length > maxChars;

  return {
    url,
    content: markdown.slice(0, maxChars),
    truncated,
    success: true,
    contentType,
    ...(title && { title }),
    ...(description && { description }),
  };
}
