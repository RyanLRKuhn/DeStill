import { request as httpsRequest } from "https";
import { createTaskIfNotExists } from "./jira-sync";

export interface LinearSettings {
  linearApiKey?: string;
  linearEnabled?: boolean;
  linearStatusFilters?: string[];
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type StoreInstance = {
  get(key: string): any;
  set(key: string, value: unknown): void;
};

function linearPost(apiKey: string, query: string, variables?: Record<string, unknown>): Promise<string> {
  return new Promise((resolve, reject) => {
    const payload = { query, variables };
    const body = JSON.stringify(payload);
    console.log("[linear] POST https://api.linear.app/graphql", JSON.stringify(payload));
    const req = httpsRequest(
      "https://api.linear.app/graphql",
      {
        method: "POST",
        headers: {
          Authorization: apiKey,
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
        },
      },
      (res) => {
        console.log("[linear] Response status:", res.statusCode);
        let data = "";
        res.on("data", (chunk: Buffer) => { data += chunk; });
        res.on("end", () => {
          console.log("[linear] Response body:", data);
          resolve(data);
        });
      },
    );
    req.on("error", (err) => {
      console.error("[linear] Request error:", err);
      reject(err);
    });
    req.write(body);
    req.end();
  });
}

export async function fetchLinearStates(apiKey: string): Promise<string[]> {
  const body = await linearPost(apiKey, "{ workflowStates { nodes { name } } }");
  const json = JSON.parse(body) as { data?: { workflowStates?: { nodes: { name: string }[] } } };
  const nodes = json.data?.workflowStates?.nodes ?? [];
  const seen = new Set<string>();
  const names: string[] = [];
  for (const node of nodes) {
    if (!seen.has(node.name)) {
      seen.add(node.name);
      names.push(node.name);
    }
  }
  return names.sort();
}

export async function fetchLinearIssueDetails(
  ticketUrl: string,
  apiKey: string,
): Promise<string> {
  // Linear URLs: https://linear.app/{team}/issue/{IDENTIFIER}/...
  try {
    const parts = new URL(ticketUrl).pathname.split("/");
    const issueIdx = parts.indexOf("issue");
    const identifier = issueIdx !== -1 ? parts[issueIdx + 1] : "";
    if (!identifier) return `Ticket: ${ticketUrl}`;

    const query = `
      query($id: String!) {
        issue(id: $id) {
          identifier
          title
          description
          priority
          state { name }
        }
      }
    `;
    const body = await linearPost(apiKey, query, { id: identifier });
    const json = JSON.parse(body) as {
      data?: {
        issue?: {
          identifier?: string;
          title?: string;
          description?: string;
          priority?: number;
          state?: { name: string };
        };
      };
    };
    const issue = json.data?.issue;
    if (!issue) return `Ticket: ${ticketUrl}`;

    const priorityMap: Record<number, string> = {
      0: "No priority", 1: "Urgent", 2: "High", 3: "Medium", 4: "Low",
    };
    const lines: string[] = [
      `Ticket: ${ticketUrl}`,
      issue.identifier ? `Identifier: ${issue.identifier}` : "",
      issue.title ? `Title: ${issue.title}` : "",
      issue.state?.name ? `Status: ${issue.state.name}` : "",
      issue.priority !== undefined ? `Priority: ${priorityMap[issue.priority] ?? String(issue.priority)}` : "",
    ].filter(Boolean);
    if (issue.description?.trim()) {
      lines.push(`\nDescription:\n${issue.description.trim()}`);
    }
    return lines.join("\n");
  } catch (err) {
    console.error("[linear] fetchLinearIssueDetails failed:", err);
    return `Ticket: ${ticketUrl}`;
  }
}

export async function initialLinearSync(
  store: StoreInstance,
  notifyRenderer: () => void,
): Promise<void> {
  const settings = store.get("settings") as LinearSettings;

  if (!settings.linearEnabled) {
    console.log("[linear] Linear automation is disabled — skipping initial sync");
    return;
  }

  const { linearApiKey, linearStatusFilters = [] } = settings;

  if (!linearApiKey) {
    console.warn("[linear] linearApiKey not configured — skipping initial sync");
    return;
  }

  if (linearStatusFilters.length === 0) {
    console.warn("[linear] No status filters configured — skipping initial sync");
    return;
  }

  console.log("[linear] Running initial Linear sync...");
  try {
    const query = `
      query($states: [String!]!) {
        viewer {
          assignedIssues(filter: { state: { name: { in: $states } } }) {
            nodes { identifier url }
          }
        }
      }
    `;
    const body = await linearPost(linearApiKey, query, { states: linearStatusFilters });
    console.log("[linear] Initial sync response:", body);

    const json = JSON.parse(body) as {
      data?: { viewer?: { assignedIssues?: { nodes: { identifier: string; url: string }[] } } };
    };
    const issues = json.data?.viewer?.assignedIssues?.nodes ?? [];
    console.log(`[linear] Found ${issues.length} assigned issues`);

    for (const issue of issues) {
      console.log(`[linear] issue=${issue.identifier} url=${issue.url}`);
      createTaskIfNotExists(store, notifyRenderer, issue.url);
    }
  } catch (err) {
    console.error("[linear] Initial sync failed:", err);
  }
}

const BREAKDOWN_MARKER = "## Agent Breakdown";

export async function updateLinearIssueDescription(
  apiKey: string,
  ticketUrl: string,
  breakdown: string,
): Promise<{ success: boolean; error?: string }> {
  try {
    const parts = new URL(ticketUrl).pathname.split("/");
    const issueIdx = parts.indexOf("issue");
    const identifier = issueIdx !== -1 ? parts[issueIdx + 1] : "";
    if (!identifier) return { success: false, error: "Could not parse Linear issue identifier from URL" };

    // Resolve UUID + current description first
    const lookupBody = await linearPost(
      apiKey,
      "query($id: String!) { issue(id: $id) { id description } }",
      { id: identifier },
    );
    const lookup = JSON.parse(lookupBody) as {
      data?: { issue?: { id: string; description?: string | null } };
      errors?: { message: string }[];
    };
    const issue = lookup.data?.issue;
    if (!issue) {
      return { success: false, error: lookup.errors?.[0]?.message ?? "Issue not found" };
    }

    // Replace an existing breakdown section, otherwise append one.
    const existing = issue.description ?? "";
    const markerIdx = existing.indexOf(BREAKDOWN_MARKER);
    const head = (markerIdx !== -1 ? existing.slice(0, markerIdx) : existing).trimEnd();
    const newDescription =
      (head ? head + "\n\n" : "") + BREAKDOWN_MARKER + "\n\n" + breakdown.trim() + "\n";

    const mutationBody = await linearPost(
      apiKey,
      "mutation($id: String!, $description: String!) { issueUpdate(id: $id, input: { description: $description }) { success } }",
      { id: issue.id, description: newDescription },
    );
    const mutation = JSON.parse(mutationBody) as {
      data?: { issueUpdate?: { success: boolean } };
      errors?: { message: string }[];
    };
    if (mutation.data?.issueUpdate?.success) return { success: true };
    return { success: false, error: mutation.errors?.[0]?.message ?? "issueUpdate failed" };
  } catch (err) {
    console.error("[linear] updateLinearIssueDescription failed:", err);
    return { success: false, error: String(err) };
  }
}
