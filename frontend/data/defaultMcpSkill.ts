export interface McpToolSummary {
  name: string;
  desc: string;
  write: boolean;
}

export interface DefaultMcpSkillMeta {
  id: string;
  name: string;
  filename: string;
  version: string;
  description: string;
  recommendedPath: string;
}

export const DEFAULT_MCP_SKILL: DefaultMcpSkillMeta = {
  id: 'postdove-mcp-guide',
  name: 'PostDove MCP Guide',
  filename: 'SKILL.md',
  version: '1.0.0',
  description:
    'Default read-only direction skill for AI agents operating PostDove through MCP (collections, requests, environments, and TestRail scenarios).',
  recommendedPath: '.agents/skills/postdove-mcp-guide/SKILL.md',
};

export function buildDefaultMcpSkillMarkdown(tools: readonly McpToolSummary[]): string {
  const readTools = tools.filter((t) => !t.write);
  const writeTools = tools.filter((t) => t.write);

  const formatList = (list: readonly McpToolSummary[]) =>
    list.map((t) => `- \`${t.name}\` — ${t.desc}`).join('\n');

  return `---
name: ${DEFAULT_MCP_SKILL.id}
description: ${DEFAULT_MCP_SKILL.description}
---

# PostDove MCP Direction Skill

Use this skill whenever interacting with PostDove through the \`postdove\` MCP server.

## 1. Standard Discovery Workflow
1. Call \`list_collections\` first to inspect available collections, folder hierarchy, and the active environment.
2. Call \`list_requests\` (filtered by \`folderId\` or search query when possible) to locate target endpoints.
3. Call \`get_request\` to inspect headers, query params, body, assertions, and pre/post scripts before modifying or running a request.
4. Call \`list_environments\` to verify which environment is active before executing requests.

## 2. Safety & Security Rules
- **Never expose secrets:** Do not print raw values of tokens, API keys, passwords, or cookies retrieved from environments. Refer to them by variable name (e.g., \`{{apiToken}}\`).
- **Prefer read-only inspection first:** Inspect existing collections, requests, and environments before creating or updating anything.
- **Avoid unintended mutations:** Only call WRITE tools when the user explicitly asks to create, update, duplicate, move, rename, or delete items.
- **Confirm destructive actions:** Before calling \`delete_collection\`, \`delete_request\`, \`delete_environment\`, \`delete_scenario\`, or \`delete_test_case\`, make sure the target ID and name are unambiguous.

## 3. Executing Requests
- Use \`send_saved_request\` when testing an endpoint that exists in a PostDove collection so environment variables, collection profiles, and execution history/timeline are applied properly.
- Use \`send_http_request\` only for ad-hoc probes that do not belong to a saved request.
- When reporting results, summarize HTTP status, duration, key response fields, and any failed assertions cleanly.

## 4. TestRail Scenarios & Before/After Evidence
- Inspect existing scenarios with \`list_scenarios\` and test cases with \`list_test_cases\` before adding new ones.
- Use \`create_scenario\` / \`update_scenario\` to record test roles, variables, expected results, and QA metadata.
- For refactoring, bug fixes, or performance verification, attach screenshots or recordings with \`attach_scenario_image\` using \`before\` and \`after\` stages, and add optional notes/captions explaining the difference.
- Attach supporting files (logs, CSV, PDF) or links via \`attach_scenario_attachment\`.

## 5. Available MCP Tools

### Read & Execute Tools (${readTools.length})
${formatList(readTools)}

### Write Tools (${writeTools.length})
${formatList(writeTools)}
`;
}
