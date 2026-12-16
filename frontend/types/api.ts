export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export type BodyMode = 'none' | 'multipart' | 'form' | 'json' | 'xml' | 'raw' | 'binary';

export type AuthType = 'none' | 'bearer' | 'apikey' | 'basic';

export type ActiveScreen = 'workbench' | 'environments' | 'runner' | 'testrail' | 'history' | 'mcp';

export type SplitOrientation = 'horizontal' | 'vertical';

export interface KeyValueItem {
  id: string;
  key: string;
  value: string;
  description: string;
  enabled: boolean;
}

export interface MultipartFormItem {
  id: string;
  key: string;
  value: string;
  type: 'text' | 'file';
  contentType: string;
  description: string;
  enabled: boolean;
}

export interface AuthConfig {
  type: AuthType;
  bearerToken: string;
  apiKeyName: string;
  apiKeyValue: string;
  apiKeyIn: 'header' | 'query';
  basicUsername: string;
  basicPassword: string;
}

export type AssertionSource = 'status' | 'duration' | 'json_path' | 'header' | 'body_contains';

export type AssertionOperator = 'equals' | 'not_equals' | 'contains' | 'less_than' | 'exists';

export interface AssertionRule {
  id: string;
  enabled: boolean;
  source: AssertionSource;
  property: string; // e.g., "$.status" or "content-type"
  operator: AssertionOperator;
  expected: string;
}

export interface AssertionResult {
  ruleId: string;
  label: string;
  passed: boolean;
  actual: string;
  expected: string;
}

export interface ApiRequest {
  id: string;
  folderId: string;
  name: string;
  method: HttpMethod;
  url: string;
  params: KeyValueItem[];
  headers: KeyValueItem[];
  auth: AuthConfig;
  bodyMode: BodyMode;
  bodyContent: string;
  formBody: KeyValueItem[];
  multipartBody?: MultipartFormItem[];
  binaryFilePath?: string;
  preRequestScript?: string;
  postRequestScript?: string;
  assertions: AssertionRule[];
  updatedAt: string;
  desktopVariables?: EnvironmentVariable[];
  collectionProfile?: CollectionProfile;
  postmanItem?: unknown;
  onlineCopyOf?: string;
  appliedOnlineRevision?: string;
}

export interface CollectionFolder {
  id: string;
  name: string;
  description: string;
  collapsed?: boolean;
  desktopCollection?: object;
  collectionVariables?: EnvironmentVariable[];
  collectionProfiles?: CollectionVariableProfiles;
  desktopParent?: string;
  desktopPath?: string;
  lanShared?: boolean;
  onlineCopyOf?: string;
}

export interface EnvironmentVariable {
  id: string;
  key: string;
  initialValue: string;
  currentValue: string;
  isSecret: boolean;
  enabled: boolean;
}

export type CollectionProfile = 'Production' | 'Local';

export interface CollectionVariableProfiles {
  active: CollectionProfile;
  Production: EnvironmentVariable[];
  Local: EnvironmentVariable[];
}

export interface ApiEnvironment {
  id: string;
  name: string;
  description: string;
  variables: EnvironmentVariable[];
}

export interface ParsedCookie {
  name: string;
  value: string;
  path: string;
  httpOnly: boolean;
  secure: boolean;
  sameSite: string;
  maxAge: string;
}

export interface ApiResponse {
  status: number;
  statusText: string;
  headers: Record<string, string>;
  cookies: ParsedCookie[];
  rawCookies: string[];
  body: string;
  sizeBytes: number;
  durationMs: number;
  finalUrl: string;
  timestamp: string;
  error?: string;
  assertionResults: AssertionResult[];
}

export interface HistoryEntry {
  id: string;
  requestId: string;
  requestName: string;
  method: HttpMethod;
  resolvedUrl: string;
  requestHeaders: Record<string, string>;
  requestBody: string;
  response: ApiResponse;
  environmentName: string;
}

export interface RunnerExecutionItem {
  requestId: string;
  requestName: string;
  method: HttpMethod;
  resolvedUrl: string;
  status: number | null;
  statusText: string;
  durationMs: number;
  sizeBytes: number;
  passedCount: number;
  failedCount: number;
  assertionResults: AssertionResult[];
  error?: string;
}

export type TestStatus = 'passed' | 'failed' | 'blocked' | 'retest' | 'untested';

export interface TestEvidenceImage {
  id: string;
  name: string;
  dataUrl: string;
  addedAt: string;
  stage?: 'before' | 'after' | 'result';
  caption?: string;
  mediaType?: 'image' | 'video';
  driveFileId?: string;
  driveUrl?: string;
}

export interface TestScenarioAttachment {
  id: string;
  name: string;
  kind: 'file' | 'link';
  url?: string;
  dataUrl?: string;
  mimeType?: string;
  sizeBytes?: number;
  addedAt: string;
  driveFileId?: string;
  driveUrl?: string;
}

export interface TestScenario {
  id: string;
  folderId: string;
  name: string;
  role?: string;
  enabled: boolean;
  variables: Record<string, string>;
  expectedStatus?: number;
  tags?: string[];
  evidenceImages?: TestEvidenceImage[];
  attachments?: TestScenarioAttachment[];
  // Optional QA sheet fields (shown/edited on demand)
  testId?: string;
  testedAt?: string;
  platform?: string;
  category?: string; // Type: Implementation, Optimization, Refactor, Bug Fix, Testing
  description?: string;
  expected?: string;
  result?: TestStatus;
  label?: string;
  testNote?: string;
  pic?: string;
  comment?: string;
}

export interface TestCase {
  id: string;
  sectionId: string;
  title: string;
  priority: 'low' | 'medium' | 'high' | 'critical';
  preconditions?: string;
  requestId?: string;
  expectedResult?: string;
}

export interface TestRunResultItem {
  id: string;
  testCaseId?: string;
  requestId: string;
  requestName: string;
  method: HttpMethod;
  resolvedUrl: string;
  scenarioId?: string;
  scenarioName?: string;
  role?: string;
  status: TestStatus;
  httpStatus: number | null;
  statusText: string;
  durationMs: number;
  sizeBytes: number;
  passedCount: number;
  failedCount: number;
  assertionResults: AssertionResult[];
  error?: string;
  comment?: string;
  evidenceImages?: TestEvidenceImage[];
}

export interface TestRun {
  id: string;
  name: string;
  folderId: string;
  createdAt: string;
  environmentName: string;
  results: TestRunResultItem[];
}

export interface McpLogEntry {
  id: string;
  timestampMs: number;
  transport: string;
  method: string;
  toolName: string | null;
  ok: boolean;
  durationMs: number;
  detail: string;
}

export interface McpStatus {
  running: boolean;
  host: string;
  port: number | null;
  preferredPort: number;
  endpointUrl: string | null;
  sseUrl: string | null;
  healthUrl: string | null;
  autoStart: boolean;
  autoFallbackPort: boolean;
  requireAuth: boolean;
  allowWrite: boolean;
  maskSecrets: boolean;
  disabledTools: string[];
  token: string;
  activeSessions: number;
  lastError: string | null;
  logs: McpLogEntry[];
}

export interface McpConfigPatch {
  port?: number;
  autoStart?: boolean;
  autoFallbackPort?: boolean;
  requireAuth?: boolean;
  allowWrite?: boolean;
  maskSecrets?: boolean;
  disabledTools?: string[];
}

export interface McpSelfTestResult {
  ok: boolean;
  statusCode: number;
  latencyMs: number;
  endpointUrl: string;
  protocolVersion: string;
  toolCount: number;
  detail: string;
}

export interface StoredCookie {
  id: string;
  domain: string;
  path: string;
  key: string;
  value: string;
  expires: string;
  secure: boolean;
  httpOnly: boolean;
  updatedAt: string;
}

export type ConsoleLogLevel = 'log' | 'warn' | 'error';

export interface DevConsoleEntry {
  id: string;
  timestamp: string;
  level: ConsoleLogLevel;
  source: string;
  requestName?: string;
  message: string;
}

export interface DevNetworkEntry {
  id: string;
  timestamp: string;
  method: string;
  url: string;
  requestName: string;
  status: number;
  statusText: string;
  durationMs: number;
  sizeBytes: number;
  requestHeaders: Record<string, string>;
  responseHeaders: Record<string, string>;
  requestBody: string;
  responseBody: string;
  error?: string;
}

export interface SystemMetricsSnapshot {
  pid: number;
  uptimeSeconds: number;
  memoryMb: number;
  cpuPercent: number;
  platform: string;
}

export interface TerminalSessionInfo {
  id: string;
  title: string;
  cwd: string;
  shell: string;
  alive: boolean;
}

export interface TerminalOutputEvent {
  sessionId: string;
  stream: 'stdout' | 'stderr' | 'prompt' | 'exit';
  text: string;
  cwd?: string | null;
}

export interface GoogleAccountProfile {
  sub: string;
  name?: string | null;
  email: string;
}
