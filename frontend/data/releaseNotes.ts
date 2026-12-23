export interface ReleaseNoteItem {
  category: 'new' | 'improved' | 'fixed';
  text: string;
}

export interface ReleaseNoteEntry {
  version: string;
  title: string;
  date?: string;
  summary: string;
  url?: string;
  items: ReleaseNoteItem[];
}

export const RELEASE_NOTES: ReleaseNoteEntry[] = [
  {
    version: '0.2.59',
    title: 'Testing Suite Upgrade (Diff, Benchmark, Overlay Slider & QA Reports)',
    date: '2026-12-23',
    summary: 'Added Response Diff in Timeline, Benchmark iterations with p50/p95 latency stats in Collection Runner, Before/After Overlay Slider, Clone Test Run, and redacted Markdown/HTML QA reports in TestRail.',
    items: [
      {
        category: 'new',
        text: 'Timeline: added "Diff vs Prev" sub-tab showing status, latency delta (ms & %), size delta, changed headers, and line-by-line JSON body diff.',
      },
      {
        category: 'new',
        text: 'Collection Runner: added Benchmark Iterations (1–50) with min, avg, p50, p95, max latency and error rate summary cards.',
      },
      {
        category: 'new',
        text: 'TestRail: added "Overlay Slider" mode toggle in Before vs After Comparison, "Clone Run" for regression testing, and "Export MD" / "Export HTML" QA reports with automatic secret redaction.',
      },
    ],
  },
  {
    version: '0.2.58',
    title: 'Fix Close-to-Tray Background Persistence',
    date: '2026-12-23',
    summary: 'Fixed an issue where closing the window exited PostDove instead of keeping it running in the system tray (matching Komodoro behavior).',
    items: [
      {
        category: 'fixed',
        text: 'Removed the frontend onCloseRequested hook that triggered Tauri window destruction, and handled close-to-tray solely in Rust with RunEvent::ExitRequested protection.',
      },
      {
        category: 'improved',
        text: 'Rust emits postdove://window-hidden when hiding to the tray so pending workspace saves still flush silently in the background.',
      },
    ],
  },
  {
    version: '0.2.57',
    title: 'Run in Background (System Tray on Close)',
    date: '2026-12-23',
    summary: 'Closing the PostDove window now hides it to the system tray instead of exiting, keeping MCP, Web Mode, and unsaved drafts alive in the background.',
    items: [
      {
        category: 'new',
        text: 'Added a system tray icon with "Open Postdove" and "Quit Postdove" menu actions; left-clicking or double-clicking the tray icon restores the window.',
      },
      {
        category: 'improved',
        text: 'Clicking the window Close button now hides PostDove to the system tray and flushes pending workspace saves silently without discarding drafts or stopping MCP / Web Mode.',
      },
    ],
  },
  {
    version: '0.2.56',
    title: 'Much Faster with Large Responses',
    date: '2026-12-22',
    summary: 'Typing and switching requests stay quick even with a large JSON response open, and request names and tabs are easier to read.',
    items: [
      {
        category: 'improved',
        text: 'Large JSON responses only draw the lines near the visible area, and the Tree view loads long lists 200 items at a time. Use the search box in the response panel to search the body.',
      },
      {
        category: 'improved',
        text: 'Typing in a request no longer redraws the sidebar, response, and saved history. Runner, TestRail, History, and MCP load when first opened.',
      },
      {
        category: 'fixed',
        text: 'Long request names are no longer cut off early in the Workbench header, and the script tabs use shorter labels.',
      },
      {
        category: 'fixed',
        text: 'Web Mode waits longer for the desktop app on a busy computer instead of showing the sign-in screen.',
      },
    ],
  },
  {
    version: '0.2.55',
    title: 'Per-Image Figma-Style Zoom/Pan & Exportable Default MCP Skill',
    date: '2026-12-21',
    summary: 'Made zoom and pan independent per image in TestRail Before vs After Comparison (with Ctrl+Scroll, drag to pan, and double-click zoom), and added a built-in read-only Default MCP Skill that can be copied or exported as SKILL.md.',
    items: [
      {
        category: 'improved',
        text: 'Each image pane (Before, After, and single preview) in TestRail now has independent Figma-style zoom (50%–400%), reset (100%), Ctrl/Cmd+Scroll wheel zoom, double-click zoom toggle, and click-and-drag panning.',
      },
      {
        category: 'new',
        text: 'Added a read-only Default MCP Skill (postdove-mcp-guide) in the MCP view with preview, Copy SKILL.md, and Export SKILL.md actions to guide AI agents using PostDove via MCP.',
      },
    ],
  },
  {
    version: '0.2.54',
    title: 'Zoom In / Out in TestRail Before vs After Comparison',
    date: '2026-12-21',
    summary: 'Added zoom in, zoom out, and reset zoom controls to the TestRail Before vs After Comparison and screenshot preview modal so you can inspect image details closely.',
    items: [
      {
        category: 'new',
        text: 'Added Zoom Out (-), zoom percentage reset (100%), and Zoom In (+) buttons (50%–400%) to the TestRail screenshot preview & Before vs After Comparison dialog with scrollable image viewports.',
      },
    ],
  },
  {
    version: '0.2.53',
    title: 'Lighter on Memory',
    date: '2026-12-19',
    summary: 'PostDove gives memory back to Windows when it is in the background.',
    items: [
      {
        category: 'improved',
        text: 'Lower memory use on Windows: when PostDove is in the background it switches WebView2 to its low-memory mode and hands unused memory back to Windows, and it does the same once shortly after start-up. Nothing changes while you are working in the app.',
      },
      {
        category: 'improved',
        text: 'WebView2 no longer runs background network checks and component updates.',
      },
    ],
  },
  {
    version: '0.2.52',
    title: 'Safer Web Mode',
    date: '2026-12-19',
    summary: 'The local Web Mode mirror now requires a per-session token.',
    items: [
      {
        category: 'fixed',
        text: 'Web Mode is now protected by a random per-session token. Other programs or users on the same computer can no longer read or replace your workspace through the local mirror. Open it with "Open in browser" from PostDove Desktop.',
      },
      {
        category: 'fixed',
        text: 'A browser tab can no longer make PostDove Desktop read local files by path; uploads from disk stay a desktop-only feature.',
      },
      {
        category: 'fixed',
        text: 'A mirror tab left open across a Desktop restart no longer treats the new session as older than itself.',
      },
    ],
  },
  {
    version: '0.2.51',
    title: 'Bug Sweep & Cleaner Screens',
    date: '2026-12-19',
    summary: 'A broad bug sweep across requests, sharing, History, Runner and TestRail, with tidier layouts.',
    items: [
      {
        category: 'fixed',
        text: 'Sharing: "Update collections" on a recipient now refreshes only the collections that person already has. Before, it could send them whatever was ticked in the panel for someone else.',
      },
      {
        category: 'fixed',
        text: 'Saving no longer fails after many requests. History keeps every entry but clips large bodies, and credentials in request headers are no longer stored in plain text.',
      },
      {
        category: 'fixed',
        text: 'Typing a non-Latin username in Basic auth no longer crashes the whole window. A recovery screen now appears instead of a blank window if anything unexpected breaks.',
      },
      {
        category: 'fixed',
        text: 'Raw and XML bodies are sent exactly as typed; text after // (for example https://...) is no longer cut off.',
      },
      {
        category: 'fixed',
        text: 'A failing post-request script no longer replaces the real response with "Network Error", in the Workbench, Runner and TestRail.',
      },
      {
        category: 'fixed',
        text: 'History showed "Invalid Date" for entries recorded by MCP.',
      },
      {
        category: 'fixed',
        text: 'Requests: no more duplicate Authorization headers, query parameters stay before #fragments, + in a query means a space, {{variables}} stay readable in the URL, and header values with accents are accepted.',
      },
      {
        category: 'fixed',
        text: 'Cookies no longer match sibling paths (/api no longer matches /apiv2). cURL snippets escape single quotes.',
      },
      {
        category: 'fixed',
        text: 'Runner: failing pm.test checks now count as failed, there is a Stop button, and a run stops when you leave the screen.',
      },
      {
        category: 'fixed',
        text: 'PostDove asks before closing with unsaved request edits, and before discarding edits on a shared request tab.',
      },
      {
        category: 'fixed',
        text: 'Deleting a folder also removes its TestRail scenarios and cases. Deleting an environment asks first, and environment names cannot be empty.',
      },
      {
        category: 'fixed',
        text: 'Desktop recipients who never granted Drive access now keep receiving updates to shared collections.',
      },
      {
        category: 'improved',
        text: 'Runner: the Run button stays visible under a scrolling folder list. Request tabs fit with shorter Pre-request / Post-request labels, and TestRail scenario fields are no longer cut off.',
      },
    ],
  },
  {
    version: '0.2.50',
    title: 'Active Tab Always Visible',
    date: '2026-12-18',
    summary: 'The request tab strip now keeps the request you are working on in view.',
    items: [
      {
        category: 'fixed',
        text: 'Selecting a request from the sidebar or History scrolls its tab into view. Before, with many tabs open, the active tab could sit off-screen and no tab looked selected.',
      },
      {
        category: 'improved',
        text: 'The tab strip no longer shows a scrollbar over the tabs. Scroll it sideways with the mouse wheel.',
      },
    ],
  },
  {
    version: '0.2.49',
    title: 'Keep All Execution History (Display Limited in History Tab)',
    date: '2026-12-18',
    summary: 'Removed the storage cap on execution history so all past runs and Timeline records are preserved, while the History tab continues to display up to 60 entries.',
    items: [
      {
        category: 'improved',
        text: 'Stored all execution history entries across Workbench, MCP runs, and workspace saves without truncation.',
      },
    ],
  },
  {
    version: '0.2.48',
    title: 'Preserve Execution History (500 Stored, 60 Displayed)',
    date: '2026-12-18',
    summary: 'Increased persisted execution history capacity from 60 to 500 entries so older request runs and Timeline records are preserved, while keeping the History feed capped at 60 displayed items.',
    items: [
      {
        category: 'improved',
        text: 'Preserved up to 500 execution history entries across Workbench, MCP runs, and workspace saves so Timeline & last responses are not evicted prematurely.',
      },
      {
        category: 'improved',
        text: 'Kept the Execution History feed displaying the latest 60 matching entries.',
      },
    ],
  },
  {
    version: '0.2.47',
    title: '20s Auto-Logout Countdown on Workspace Open Failure',
    date: '2026-12-18',
    summary: 'When opening the Drive workspace fails after sign-in, PostDove now shows a 20-second countdown to automatic logout along with a manual Logout button.',
    items: [
      {
        category: 'improved',
        text: 'Added a 20-second auto-logout countdown and Logout button on the "Retry opening workspace" error screen.',
      },
    ],
  },
  {
    version: '0.2.46',
    title: 'Per-Recipient Collection Selection & Shared List in Pairings',
    date: '2026-12-18',
    summary: 'Choose which enabled (green) collections/folders to share per recipient, and see which collections are shared with each user in Online pairings.',
    items: [
      {
        category: 'new',
        text: 'Added checkboxes to enabled (green) collections in Share collections so you can pick a subset per recipient instead of sharing all green collections.',
      },
      {
        category: 'new',
        text: 'Online pairings now lists the shared collection badges for each user with a quick Select button to load and update their shared collections.',
      },
    ],
  },
  {
    version: '0.2.45',
    title: 'Auto-Connect Accepted Invitations & Clear Enabled Share Tree',
    date: '2026-12-18',
    summary: 'Accepted invitations now auto-connect directly without the Google Drive file-approval prompt, and Share collections displays only enabled (green) collections with their full folder hierarchy and requests.',
    items: [
      {
        category: 'fixed',
        text: 'Removed the "Allow access to this file" prompt and auto-connected accepted invitations immediately in Tauri.',
      },
      {
        category: 'improved',
        text: 'Share collections now lists only collections/folders enabled in the sidebar (green share icon) with nested subfolders and request items.',
      },
    ],
  },
  {
    version: '0.2.44',
    title: 'Double-Click Inline Request Rename in Sidebar',
    date: '2026-12-18',
    summary: 'Double-clicking any request in the Collections sidebar now opens an inline rename input with confirm (check) and cancel (X) buttons.',
    items: [
      {
        category: 'new',
        text: 'Added double-click inline rename mode for requests in Sidebar with check/cancel actions, Enter to save, and Escape to cancel.',
      },
    ],
  },
  {
    version: '0.2.43',
    title: 'Body Copy Dropdown (Raw & Resolved Variables)',
    date: '2026-12-18',
    summary: 'Added a Copy dropdown beside Edit body in the JSON/Raw body editor so you can copy either the raw template or the payload with {{variables}} resolved to their current values.',
    items: [
      {
        category: 'new',
        text: 'Added Copy select menu in JsonCodeEditor toolbar with "Copy raw" and "Copy with resolved variables" options.',
      },
    ],
  },
  {
    version: '0.2.42',
    title: 'Response Timeline Tab (Request, Response & Network)',
    date: '2026-12-18',
    summary: 'Added a Timeline tab to the Response pane showing execution history for the active request with expandable Request, Response, and Network sub-views.',
    items: [
      {
        category: 'new',
        text: 'Added Timeline tab in ResponsePane with execution count badge and Clear Timeline button.',
      },
      {
        category: 'new',
        text: 'Added expandable timeline entries with Request, Response (status, duration, size, collapsible headers, and formatted body), and Network sub-tabs.',
      },
    ],
  },
  {
    version: '0.2.41',
    title: 'Stay Signed In & Correct Environment Labels',
    date: '2026-12-18',
    summary: 'PostDove remembers your sign-in after a restart, shows the environment you actually picked, and fixes a round of small state bugs across the app.',
    items: [
      {
        category: 'fixed',
        text: 'PostDove now keeps you signed in after you close and reopen it. The saved session was being blocked at startup, so you were asked to sign in every time.',
      },
      {
        category: 'fixed',
        text: 'If Google Drive access expired, the sign-in screen now reconnects Google Drive instead of retrying a load that could never succeed.',
      },
      {
        category: 'fixed',
        text: 'The environment button and status bar show the environment you selected. A collection variable profile is shown next to it (for example "Staging EU-West · Local") instead of replacing its name.',
      },
      {
        category: 'fixed',
        text: 'Closing the window saves your latest changes first, so a just-switched environment or edit is no longer lost.',
      },
      {
        category: 'fixed',
        text: 'History records the selected environment, and the Environments screen marks the same environment as active as the header does.',
      },
      {
        category: 'fixed',
        text: 'Scripts that set environment variables no longer copy scenario test data (such as emails and passwords) into the environment.',
      },
      {
        category: 'fixed',
        text: 'The URL preview, code snippet and script test use the selected scenario, matching what Send actually does.',
      },
      {
        category: 'fixed',
        text: 'Runner: the report header shows a proper separator, and post-request scripts can use pm.sendRequest like in the Workbench.',
      },
      {
        category: 'fixed',
        text: 'MCP no longer shows a fake token before the server starts, and signing out clears the workspace that MCP clients can read.',
      },
      {
        category: 'fixed',
        text: '"Copied" only appears when copying actually succeeded. The TestRail import box starts empty instead of with demo rows.',
      },
      {
        category: 'improved',
        text: 'Sidebar width, sidebar visibility and the request/response split are remembered between launches.',
      },
      {
        category: 'improved',
        text: 'Shortcut hints show Ctrl on Windows and Linux. "Open in Workbench" is disabled for history entries whose request was deleted.',
      },
    ],
  },
  {
    version: '0.2.40',
    title: 'Shared Collections Open Instantly',
    date: '2026-12-17',
    summary: 'Invited collaborators open and edit shared collections right away: no Google file picker, no extra approval, no unverified-app warning.',
    items: [
      {
        category: 'new',
        text: 'Shared collections now travel through PostDove sharing, readable only by you and the person you invited. Accepting an invitation is all it takes.',
      },
      {
        category: 'improved',
        text: 'Edits from both sides sync through the same channel, with the same conflict protection. Your Google Drive copy stays as the owner backup.',
      },
      {
        category: 'improved',
        text: 'Collections shared with older versions upgrade automatically the next time the owner opens PostDove.',
      },
    ],
  },
  {
    version: '0.2.39',
    title: 'No More "Google Has Not Verified This App" Warning',
    date: '2026-12-17',
    summary: 'Back to the safe Drive permission so Google no longer shows the unverified-app warning; shared collections ask for approval automatically.',
    items: [
      {
        category: 'fixed',
        text: 'Reverted the full Google Drive permission added in 0.2.38. PostDove uses only the app-file permission again, so sign-in shows no unverified-app warning.',
      },
      {
        category: 'improved',
        text: 'After you accept an invitation, PostDove opens the one-click Google approval for that file by itself and loads the collection right after you click Allow.',
      },
    ],
  },
  {
    version: '0.2.38',
    title: 'PostDove Slate UI & One-Click Shared Collections',
    date: '2026-12-17',
    summary: 'A refreshed interface across every screen, and invited collections now open without picking a file in Google Picker.',
    items: [
      {
        category: 'fixed',
        text: 'Accepted invitations open automatically. PostDove now requests Google Drive access once (instead of per-file Google Picker selection), so shared collections load by themselves.',
      },
      {
        category: 'improved',
        text: 'New "Slate" look: cooler dark palette, higher-contrast muted text, softer 8px radii, clearer focus rings, pill navigation and a glowing Send button.',
      },
      {
        category: 'improved',
        text: 'Online Sharing dialog redesigned with invitation cards and a single one-time "Allow Drive access" prompt only when needed.',
      },
    ],
  },
  {
    version: '0.2.36',
    title: 'Fix tauri.conf.json Syntax & Release Build',
    date: '2026-12-17',
    summary: 'Fixed a trailing double-comma syntax error in tauri.conf.json that blocked the v0.2.35 release pipeline.',
    items: [
      {
        category: 'fixed',
        text: 'Removed duplicate comma in src-tauri/tauri.conf.json and verified JSON parsing across all manifest files.',
      },
    ],
  },
  {
    version: '0.2.35',
    title: 'CI Build Fix (Frontend Dist Before Rust Tests)',
    date: '2026-12-17',
    summary: 'Fixed GitHub Actions CI failure (exit code 101) by building frontend assets (dist/) before running cargo test.',
    items: [
      {
        category: 'fixed',
        text: 'Built frontend assets (npm run build) before running cargo test in build-desktop.yml so tauri-build finds ../dist during automated connection tests.',
      },
    ],
  },
  {
    version: '0.2.34',
    title: 'Persistent Login Session & Automatic Google Drive Token Refresh',
    date: '2026-12-17',
    summary: 'PostDove now stays signed in across app restarts and automatically refreshes Google Drive & Firebase tokens in the background so you are not logged out after an hour or on every reopen.',
    items: [
      {
        category: 'new',
        text: 'Persisted Google & Firebase refresh sessions to app data (auth-session.json) and added automatic session restoration on startup via google_restore_session.',
      },
      {
        category: 'fixed',
        text: 'Requested offline Google OAuth refresh tokens and automatically refreshed expired Drive access tokens instead of disconnecting after 1 hour or on transient network errors.',
      },
    ],
  },
  {
    version: '0.2.33',
    title: 'Online Sharing Connection Fix & Automated Connection Testing',
    date: '2026-12-17',
    summary: 'Fixed Online Sharing sync freezes and Google Picker file authorization edge cases, added a live Test Connection button, and enforced automated connection tests in every development build.',
    items: [
      {
        category: 'fixed',
        text: 'Stopped blocking the Online Sharing modal behind a full workspace upload during auto-sync so Allow access to this file stays responsive, and added 120s timeout + retry to shared Drive snapshot reads.',
      },
      {
        category: 'fixed',
        text: 'Accepted comma-separated picked_file_ids and surfaced detailed OAuth error descriptions during Google Picker file authorization.',
      },
      {
        category: 'new',
        text: 'Added a Test Connection button (drive_test_connection) in Online Sharing and automated JS & Rust connection tests in npm test and GitHub Actions CI before every build.',
      },
    ],
  },
  {
    version: '0.2.32',
    title: 'Complete CRUD Across UI, MCP (33 Tools) & Skills',
    date: '2026-12-17',
    summary: 'Completed missing CRUD operations in TestRail Test Cases UI, expanded the PostDove MCP Server to 33 full-CRUD tools across collections, requests, environments, scenarios, and test cases, and updated skill documentation.',
    items: [
      {
        category: 'new',
        text: 'Added inline Edit/Update support for TestRail Test Cases (title, priority, linked endpoint, preconditions, expected result) in the Test Cases Repository.',
      },
      {
        category: 'new',
        text: 'Added 9 new MCP tools: move_collection, duplicate_request, update_environment, duplicate_environment, delete_environment, list_test_cases, create_test_case, update_test_case, and delete_test_case (33 total MCP tools).',
      },
      {
        category: 'improved',
        text: 'Extended MCP update_request to also edit folderId, query parameters, assertions, preRequestScript, and postRequestScript, and documented all CRUD tools in postdove-drive skill.',
      },
    ],
  },
  {
    version: '0.2.31',
    title: 'Automatic Google Drive Media Offloading (No More 24 MiB Workspace Limit)',
    date: '2026-12-16',
    summary: 'Automatically offloads large TestRail screenshots, video recordings, and attachments into My Drive/PostDove/PostDove Evidence so PostDove Workspace.json stays lightweight and never hits the 24 MiB limit.',
    items: [
      {
        category: 'fixed',
        text: 'Fixed "The workspace exceeds the 24 MiB Google Drive limit" errors when saving workspaces with multiple TestRail videos, screenshots, or file attachments.',
      },
      {
        category: 'improved',
        text: 'Large media (>150 KB) is now stored as dedicated files in My Drive/PostDove/PostDove Evidence and loaded on demand when previewed, downloaded, or shared via Copy Drive Link.',
      },
    ],
  },
  {
    version: '0.2.30',
    title: 'Faster & More Reliable Google Drive Workspace Saves',
    date: '2026-12-16',
    summary: 'Fixed intermittent HTTPS response errors when creating folders or saving large workspaces to Google Drive by increasing Drive transfer timeouts, avoiding redundant full-file downloads, and adding transient retries.',
    items: [
      {
        category: 'fixed',
        text: 'Fixed "Could not save workspace: Could not read the HTTPS response" errors by using a dedicated 120s Drive HTTP client timeout and automatic retry on transient network/timeout errors.',
      },
      {
        category: 'improved',
        text: 'Optimized drive_save_workspace to verify remote sha256Checksum via metadata (~1 KB) instead of re-downloading the entire multi-MB workspace JSON on every folder or request change.',
      },
    ],
  },
  {
    version: '0.2.29',
    title: 'Duplicate Collection & Folder (UI + MCP)',
    date: '2026-12-16',
    summary: 'Added a Duplicate Collection / Folder action in the sidebar and a matching duplicate_collection MCP tool that clones nested subfolders, requests, and TestRail scenarios.',
    items: [
      {
        category: 'new',
        text: 'Added a Duplicate button on collections and folders in the sidebar to clone the entire folder tree, saved requests, and TestRail scenarios with unique copy names.',
      },
      {
        category: 'new',
        text: 'Added the duplicate_collection MCP tool (24 total MCP tools) with automatic UI synchronization.',
      },
    ],
  },
  {
    version: '0.2.28',
    title: 'Copy Google Drive Link for TestRail Media',
    date: '2026-12-16',
    summary: 'Added a Copy Drive Link button next to Download in the TestRail preview modal so screenshots and video recordings can be uploaded to Google Drive and shared with teammates.',
    items: [
      {
        category: 'new',
        text: 'Added Copy Drive Link next to Download in the TestRail media preview modal — uploads the screenshot/video to My Drive/PostDove/PostDove Evidence, enables anyone-with-link read access, caches the link, and copies it to the clipboard.',
      },
    ],
  },
  {
    version: '0.2.27',
    title: 'Video Attachment Pop-up & Persistent Folder Expand State',
    date: '2026-12-15',
    summary: 'Video attachments now open in a playable pop-up, and the collection tree remembers which folders are expanded or collapsed across logins.',
    items: [
      {
        category: 'fixed',
        text: 'Clicking a video file in a scenario\'s Attachments list (e.g. .webm / .mp4 added via MCP) now opens a pop-up player instead of a plain download link.',
      },
      {
        category: 'improved',
        text: 'The expanded/collapsed state of collections and folders in the sidebar is now saved and restored after re-login or restart.',
      },
    ],
  },
  {
    version: '0.2.26',
    title: 'Before/After Video Recording Support (Image or Video)',
    date: '2026-12-15',
    summary: 'Extended TestRail Before/After slots and MCP attach_scenario_image to support optional recorded videos (WebM/MP4/OGG/MOV) alongside screenshots for side-by-side playback.',
    items: [
      {
        category: 'new',
        text: 'Before and After slots in TestRail now accept either images (up to 2 MiB) or recorded videos (.webm, .mp4, .ogg, .mov up to 15 MiB) with video thumbnails, play badges, and side-by-side comparison playback.',
      },
      {
        category: 'new',
        text: 'Extended MCP attach_scenario_image to accept video recordings (e.g. from Gemini Antigravity / Playwright browser sessions) with automatic mediaType detection.',
      },
      {
        category: 'fixed',
        text: 'Added media-src data: blob: to Tauri CSP so embedded Before/After video recordings play reliably in the desktop app.',
      },
    ],
  },
  {
    version: '0.2.25',
    title: 'Full English UI Localization',
    date: '2026-12-15',
    summary: 'Standardized all UI labels, tooltips, placeholders, guides, and QA CSV headers across PostDove into English.',
    items: [
      {
        category: 'improved',
        text: 'Translated all remaining UI text in TestRail, MCP Server view, Web Mode, Cookie Manager, DevTools terminal, default script templates, and MCP tool schemas to consistent English.',
      },
      {
        category: 'improved',
        text: 'Updated TestRail Type options to Implementation, Optimization, Refactor, Bug Fix, and Testing, and QA CSV header to Type (while preserving backward-compatible CSV import).',
      },
    ],
  },
  {
    version: '0.2.24',
    title: 'Before/After Image Captions & Implementation Type',
    date: '2026-12-14',
    summary: 'Added optional per-image captions below Before and After screenshots (including side-by-side comparison preview and MCP support) plus Implementation option in Type.',
    items: [
      {
        category: 'new',
        text: 'Added optional caption inputs below each Before and After screenshot in TestRail, displayed in both the Scenario card and the full-size Compare modal (also supported via MCP attach_scenario_image caption argument).',
      },
      {
        category: 'improved',
        text: 'Added Implementation to the Type selector alongside Optimization, Refactor, Bug Fix, and Testing.',
      },
    ],
  },
  {
    version: '0.2.23',
    title: 'TestRail File/Link Attachments & Scenario Type (Optimization / Refactor / Bug Fix / Testing)',
    date: '2026-12-14',
    summary: 'Added dedicated file & link attachments alongside Before/After screenshots, an optional Type context selector, QA Sheet timestamp/suggestions, and matching MCP attachment tools.',
    items: [
      {
        category: 'new',
        text: 'Added dedicated Attachments per TestRail scenario (upload files up to 5 MiB or add URL links) separately from the 2-slot Before/After screenshots, with full QA Sheet CSV import/export.',
      },
      {
        category: 'new',
        text: 'Added optional Type (category) selector per scenario: Optimization, Refactor, Bug Fix, and Testing (searchable and included in QA CSV & MCP).',
      },
      {
        category: 'new',
        text: 'Added attach_scenario_attachment and delete_scenario_attachment MCP tools (23 total MCP tools) with live UI sync.',
      },
      {
        category: 'improved',
        text: 'Added 1-click Now timestamp button for Test Date/Time and datalist suggestions for Platform and Label.',
      },
    ],
  },
  {
    version: '0.2.22',
    title: 'Complete MCP CRUD Tools (21 Tools)',
    date: '2026-12-14',
    summary: 'Completed the PostDove MCP Server toolset with full CRUD support across collections, requests, environments, and TestRail scenarios/screenshots.',
    items: [
      {
        category: 'new',
        text: 'Added delete_collection (cascading nested folders, requests, and scenarios) and delete_request MCP tools with automatic UI/tab cleanup.',
      },
      {
        category: 'new',
        text: 'Added create_environment and delete_environment_variable MCP tools for full environment management.',
      },
      {
        category: 'new',
        text: 'Added update_scenario, delete_scenario, and delete_scenario_image MCP tools, plus optional QA Sheet fields support in create_scenario and update_scenario.',
      },
    ],
  },
  {
    version: '0.2.21',
    title: 'Flexible TestRail Cards, Resizable Sidebar, Filters & QA Sheet Fields',
    date: '2026-12-14',
    summary: 'Overhauled the TestRail UI with a resizable sidebar, on-demand section picker, search & role filters, flexible Scenario cards with QA Sheet fields & CSV export, and strict 2-slot Before/After screenshots.',
    items: [
      {
        category: 'new',
        text: 'Added a resizable TestRail sidebar, search input, section filter (With Scenarios / With Before/After / All), role filter, and an on-demand Add Section picker so TestRail only shows sections you need.',
      },
      {
        category: 'new',
        text: 'Added optional QA Sheet fields per scenario (Test ID #, Date, Platform, PIC, Result, Label, Description, Expected, Test Note, Comment), + Before/After Check preset, and QA Sheet CSV import/export.',
      },
      {
        category: 'improved',
        text: 'Replaced the cramped scenario table with spacious Scenario Cards featuring dynamic add/remove Key-Value variables and side-by-side Before/After comparison.',
      },
      {
        category: 'fixed',
        text: 'Enforced strictly 2 screenshot slots (1 Before + 1 After, replacing by stage) across the UI, MCP attach_scenario_image, and workspace sync.',
      },
    ],
  },
  {
    version: '0.2.20',
    title: 'Separate TestRail Tab from Collection Runner',
    date: '2026-12-14',
    summary: 'Separated TestRail (Scenarios, Test Cases, Test Runs, Before/After Screenshots) into its own dedicated top-level navigation tab while keeping Collection Runner simple and focused.',
    items: [
      {
        category: 'improved',
        text: 'Added a dedicated TestRail tab in the top navigation bar (and Command Palette) for multi-scenario testing, Test Cases, Test Runs, and Before/After screenshots.',
      },
      {
        category: 'improved',
        text: 'Restored the Runner tab to the clean, focused single-collection runner experience.',
      },
      {
        category: 'fixed',
        text: 'Allowed data: and blob: image sources in Tauri CSP (img-src) so scenario screenshots and Before/After previews open and render properly on Desktop.',
      },
    ],
  },
  {
    version: '0.2.19',
    title: 'Before/After Scenario Screenshots & MCP Attachment',
    date: '2026-12-14',
    summary: 'Attach compressed Before/After screenshots to scenarios and test run results via upload, Ctrl+V paste, or the new attach_scenario_image MCP tool.',
    items: [
      {
        category: 'new',
        text: 'Added Before/After screenshot attachments on scenarios and test run results with automatic image compression, Ctrl+V paste, and side-by-side Before vs After lightbox comparison.',
      },
      {
        category: 'new',
        text: 'Added the attach_scenario_image MCP write tool so AI agents (such as Playwright runners) can attach local or base64 screenshots directly to scenarios.',
      },
    ],
  },
  {
    version: '0.2.18',
    title: 'TestRail-Style Scenarios, Test Cases & Test Runs',
    date: '2026-12-14',
    summary: 'Added TestRail-inspired test cases, multi-scenario data-driven execution (role, email, password, expected status), Workbench scenario switcher, and MCP scenario tools.',
    items: [
      {
        category: 'new',
        text: 'Added Scenarios & Cases management in Runner with role, email, password, extra variables, expected HTTP status, Auth Presets, CSV/JSON import, and Test Cases repository.',
      },
      {
        category: 'new',
        text: 'Added multi-scenario Runner execution with isolated per-scenario tokens, Block-on-fail mode, TestRail status progress bars (Passed/Failed/Blocked/Retest/Untested), saved Test Runs with manual triage comments, CSV/JSON export, Workbench Scenario picker, and MCP list_scenarios/create_scenario tools.',
      },
    ],
  },
  {
    version: '0.2.17',
    title: 'Stop Auto-Creating timestamp Variable',
    date: '2026-12-14',
    summary: 'Default pre-request scripts no longer automatically write a timestamp variable into collection or environment variables.',
    items: [
      {
        category: 'fixed',
        text: 'Removed automatic pw.env.set("timestamp", ...) from DEFAULT_PRE_REQUEST_SCRIPT and VOC_PRE_REQUEST_EXAMPLE so collection variables stay clean.',
      },
    ],
  },
  {
    version: '0.2.16',
    title: 'Rename Collection & MCP rename_collection Tool',
    date: '2026-12-14',
    summary: 'Rename collections and nested subfolders directly from the sidebar or through the new rename_collection MCP tool.',
    items: [
      {
        category: 'new',
        text: 'Added an inline Rename action (pencil icon) on collections and subfolders in the sidebar with empty, slash, and duplicate sibling validation.',
      },
      {
        category: 'new',
        text: 'Added the rename_collection MCP write tool (folderId, name, optional description) with live workspace sync and MCP Tools list integration.',
      },
    ],
  },
  {
    version: '0.2.15',
    title: 'History Collection Search & Footer Web Mode',
    date: '2026-12-14',
    summary: 'Added collection filtering and search to Execution History, and moved the Web Mode toggle into the bottom status bar next to Sharing.',
    items: [
      {
        category: 'new',
        text: 'Added an All Collections filter dropdown and collection/folder path matching in Execution History search (including nested subfolders).',
      },
      {
        category: 'improved',
        text: 'Moved the Web Mode toggle, localhost port badge, and Mirror · Desktop indicator from the top header to the bottom status bar inline with Sharing.',
      },
    ],
  },
  {
    version: '0.2.14',
    title: 'Local Web Mode Mirror',
    date: '2026-12-14',
    summary: 'Mirror PostDove Desktop live in your local browser (127.0.0.1 only) with two-way workspace sync and CORS-free request execution.',
    items: [
      {
        category: 'new',
        text: 'Added a Web Mode toggle and clickable localhost:<port> button in the Desktop header (persisted across restarts, loopback-only 127.0.0.1 / [::1]).',
      },
      {
        category: 'new',
        text: 'Mirrored browser sessions connect directly to PostDove Desktop without re-login, stay in two-way sync via SSE, and execute HTTP requests through Desktop without CORS restrictions.',
      },
    ],
  },
  {
    version: '0.2.13',
    title: 'Persist Last Response Across Relogin',
    date: '2026-12-11',
    summary: 'Last HTTP response payloads, headers, cookies, and test assertion results are now preserved across sign-out, relogin, and restart.',
    items: [
      {
        category: 'fixed',
        text: 'Persisted per-request last responses (responsesById) in the workspace with fallback hydration from History, so previously tested endpoints keep their body, headers, cookies, and Test Results after relogin.',
      },
      {
        category: 'improved',
        text: 'Flushed pending workspace saves before signing out so recent test runs are guaranteed to sync to Google Drive before logout.',
      },
    ],
  },
  {
    version: '0.2.12',
    title: 'MCP create_collection Tool',
    date: '2026-12-11',
    summary: 'Added the create_collection MCP tool so AI agents can create top-level collections and nested subfolders directly in PostDove Desktop.',
    items: [
      {
        category: 'new',
        text: 'Added the create_collection MCP write tool (with optional description and parentId for creating subfolders) plus live frontend workspace sync.',
      },
      {
        category: 'improved',
        text: 'Exposed create_collection in the MCP Tools configuration list with write-permission gating and validation.',
      },
    ],
  },
  {
    version: '0.2.11',
    title: 'Cascading Parent/Child Folder Sharing Selection',
    date: '2026-12-09',
    summary: 'Selecting a parent folder now cascades to all nested subfolders, and selecting all children automatically checks their parent with indeterminate states for partial selections.',
    items: [
      {
        category: 'improved',
        text: 'Checking or unchecking a parent collection/folder in Online Sharing or Sidebar cascades recursively to all unlocked subfolders.',
      },
      {
        category: 'improved',
        text: 'Checking all direct subfolders automatically checks their parent (bubbling up to the root), while partially selected parents display an indeterminate dash indicator.',
      },
    ],
  },
  {
    version: '0.2.10',
    title: 'Larger Online Sharing Modal & Nested Folder Tree',
    date: '2026-12-09',
    summary: 'Wider Online Sharing dialog with a taller, true hierarchical folder tree for selecting collections and subfolders.',
    items: [
      {
        category: 'improved',
        text: 'Expanded the Online Sharing modal (max-w-2xl) and collection picker height so actions and pairings fit comfortably.',
      },
      {
        category: 'improved',
        text: 'Replaced the flat collection checklist with a nested, collapsible folder tree featuring indentation, vertical guide lines, folder icons, request counts, and Expand/Collapse all controls.',
      },
    ],
  },
  {
    version: '0.2.9',
    title: 'Dedicated Releases Repository & Updater Migration',
    date: '2026-12-09',
    summary: 'Desktop releases, release notes, and auto-updater endpoints now publish to the dedicated postdove-releases repository.',
    items: [
      {
        category: 'improved',
        text: 'Desktop installers, updater packages, and latest.json now publish to the dedicated fiansyahm31125/postdove-releases repository.',
      },
      {
        category: 'improved',
        text: 'Desktop auto-updater and in-app Release Notes (Desktop & Web) now fetch releases from fiansyahm31125/postdove-releases.',
      },
    ],
  },
  {
    version: '0.2.8',
    title: 'Body // Line Comments & Compact Header',
    date: '2026-12-07',
    summary: 'Full-line and trailing // comment support across JSON, RAW/TEXT, and XML bodies, plus a cleaner, non-scrolling header.',
    items: [
      {
        category: 'new',
        text: 'Support for // full-line and trailing inline comments across JSON, RAW/TEXT, and XML request bodies, with Ctrl+/ toggle shortcut.',
      },
      {
        category: 'improved',
        text: 'Commented lines and trailing // segments are visually dimmed (with variable pills disabled inside comments) and stripped before sending, validating, formatting, or minifying while preserving // inside quoted strings.',
      },
      {
        category: 'improved',
        text: 'Header navigation (Workbench through MCP) now displays all items without horizontal scrolling.',
      },
      {
        category: 'improved',
        text: 'Account button now shows a compact initial avatar icon in the header, with user details and Appearance settings moved inside the Account dropdown.',
      },
    ],
  },
  {
    version: '0.2.7',
    title: 'Web Firestore Invitations & Shared Drive Access',
    date: '2026-12-07',
    summary: 'Live Firestore invitation notifications on PostDove Web, faster 10s polling, and Web shared Drive file authorization.',
    items: [
      {
        category: 'new',
        text: 'Live Firebase/Firestore invitation notifications, Accept/Decline, and outgoing invite alerts now work on PostDove Web.',
      },
      {
        category: 'new',
        text: 'Added "Allow access to this file" Google Drive shared-file authorization flow for PostDove Web recipients.',
      },
      {
        category: 'improved',
        text: 'Faster 10-second invitation polling and instant refresh when opening the header Notifications bell.',
      },
      {
        category: 'fixed',
        text: 'Fixed DRIVE_FILE_ACCESS detection on Web errors so the authorization button appears reliably.',
      },
    ],
  },
  {
    version: '0.2.6',
    title: 'Header Notifications & Invite Reliability Fix',
    date: '2026-12-07',
    summary: 'Notification bell next to Account with live invitation toasts, plus Google Drive invite HTTP 400 fix.',
    items: [
      {
        category: 'new',
        text: 'Added Notification bell button right next to Account with unread badge, live toast popups, inline Accept/Decline for incoming invitations, and collaborative update activity feed.',
      },
      {
        category: 'fixed',
        text: 'Fixed HTTP 400 error when inviting collaborators on Google Drive by removing incompatible multipart If-Match on shared pairing updates and auto-retrying permission creation with notification email enabled.',
      },
      {
        category: 'improved',
        text: 'Surfaced exact Google Drive / Firebase API error messages instead of generic HTTP status codes, and deferred saving pairing metadata until permission grant succeeds.',
      },
    ],
  },
  {
    version: '0.2.5',
    title: 'Web Parity & Online Sharing UX Improvements',
    date: '2026-12-07',
    summary: 'Full Web/Desktop Online Sharing parity, inline collection selection in Online Sharing, Copy Share Link, and Google Drive/LAN sharing tooltips.',
    items: [
      {
        category: 'new',
        text: 'Select collections/folders to share directly inside the Online Sharing modal without leaving the dialog.',
      },
      {
        category: 'new',
        text: 'Full Online Sharing & conflict alert parity on PostDove Web, plus "What’s new?" changelog modal and Google account profile sync.',
      },
      {
        category: 'new',
        text: 'Added one-click "Copy link" button on Online Pairings for opening shared collections directly.',
      },
      {
        category: 'improved',
        text: 'Updated sidebar sharing toggle tooltip to clearly indicate Google Drive & LAN sharing status.',
      },
      {
        category: 'fixed',
        text: 'Fixed sidebar sharing toggle visibility on Web, false error banner on Web Drive share success, and Online Sharing sync resilience when private workspace baseline differs.',
      },
    ],
  },
  {
    version: '0.2.4',
    title: 'Collaborative Conflict Guard & What’s New',
    date: '2026-12-07',
    summary: 'Hoppscotch-style conflict alerts for shared collections plus in-app release notes modal.',
    items: [
      {
        category: 'new',
        text: 'Collaborative conflict alert when another computer updates the same shared collection, displaying the collaborator email and action taken.',
      },
      {
        category: 'new',
        text: 'One-click "Continue & Overwrite" to automatically rewrite remote collaborator updates, or "Load Their Changes" to pull the latest snapshot.',
      },
      {
        category: 'new',
        text: 'Bidirectional Online Sharing save sync so owners saving shared requests push updates directly to Google Drive.',
      },
      {
        category: 'new',
        text: 'Update details preview and interactive "What’s new?" changelog modal accessible from the footer version status.',
      },
    ],
  },
  {
    version: '0.2.3',
    title: 'Integrated Titlebar, DevTools Terminal & Cookies',
    date: '2026-12-04',
    summary: 'Custom integrated titlebar, built-in Terminal, Cookie Jar, Variable hover cards, and Drive auto-sync.',
    items: [
      {
        category: 'new',
        text: 'Integrated frameless window titlebar controls (Minimize, Maximize/Restore, Close) directly inside the IDE header.',
      },
      {
        category: 'new',
        text: 'DevTools bottom drawer with Console, Network, real-time Performance metrics, and multi-session Terminal.',
      },
      {
        category: 'new',
        text: 'Cookie Manager modal with Form & Raw editing plus automatic Set-Cookie capture and domain/path Cookie header injection.',
      },
      {
        category: 'improved',
        text: 'Smart auto-fit window sizing on unmaximized launch, quick Account menu with Reset Window Size & Sign out, and auto Drive sync on Online Sharing open.',
      },
      {
        category: 'improved',
        text: 'Variable hover popover showing scope badge, copy button, and secret value reveal toggle.',
      },
    ],
  },
  {
    version: '0.2.2',
    title: 'Collection Profiles, Scripts & Sharing Upgrades',
    date: '2026-12-02',
    summary: 'Production/Local variable profiles per collection, script variable APIs, and LAN/MCP improvements.',
    items: [
      {
        category: 'new',
        text: 'Production and Local collection variable profiles with quick active-profile switching.',
      },
      {
        category: 'new',
        text: 'Pre-request and post-request scripts can read and update environment and collection variables dynamically.',
      },
      {
        category: 'improved',
        text: 'Built-in MCP server tooling and TLS 1.3 LAN workspace sharing.',
      },
    ],
  },
];

export interface GitHubReleasePayload {
  tag?: string;
  name?: string;
  body?: string;
  publishedAt?: string;
  url?: string;
}

export function normalizeVersion(tagOrVersion: string): string {
  return tagOrVersion.trim().replace(/^v/i, '');
}

export function parseGitHubRelease(rel: GitHubReleasePayload): ReleaseNoteEntry | null {
  const version = normalizeVersion(rel.tag ?? '');
  if (!version) return null;
  const embedded = RELEASE_NOTES.find((entry) => entry.version === version);
  const rawBody = (rel.body ?? '').trim();
  const parsedItems: ReleaseNoteItem[] = [];

  if (rawBody) {
    let currentCategory: ReleaseNoteItem['category'] = 'new';
    for (const rawLine of rawBody.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      if (/^#{1,4}\s*(fix|bug)/i.test(line)) {
        currentCategory = 'fixed';
        continue;
      }
      if (/^#{1,4}\s*(improv|change|update|enhance)/i.test(line)) {
        currentCategory = 'improved';
        continue;
      }
      if (/^#{1,4}\s*(new|feat|what)/i.test(line)) {
        currentCategory = 'new';
        continue;
      }
      const bullet = line.match(/^[-*•]\s+(.+)$/);
      if (bullet) {
        parsedItems.push({
          category: currentCategory,
          text: bullet[1].replace(/\*\*/g, '').trim(),
        });
      }
    }
  }

  if (parsedItems.length > 0) {
    return {
      version,
      title: (rel.name ?? '').replace(/^Postdove\s*/i, '').trim() || `Release v${version}`,
      date: rel.publishedAt ? rel.publishedAt.slice(0, 10) : embedded?.date,
      summary: embedded?.summary ?? parsedItems[0].text,
      url: rel.url || embedded?.url,
      items: parsedItems,
    };
  }

  if (embedded) {
    return {
      ...embedded,
      date: rel.publishedAt ? rel.publishedAt.slice(0, 10) : embedded.date,
      url: rel.url || embedded.url,
    };
  }

  return rawBody
    ? {
        version,
        title: (rel.name ?? '').trim() || `Release v${version}`,
        date: rel.publishedAt ? rel.publishedAt.slice(0, 10) : undefined,
        summary: rawBody.split(/\r?\n/)[0]?.slice(0, 140) || `PostDove v${version}`,
        url: rel.url,
        items: [{ category: 'new', text: rawBody }],
      }
    : null;
}

export function mergeReleaseNotes(remote: GitHubReleasePayload[], currentVersion?: string): ReleaseNoteEntry[] {
  const byVersion = new Map<string, ReleaseNoteEntry>();
  for (const entry of RELEASE_NOTES) {
    byVersion.set(entry.version, entry);
  }
  for (const rel of remote) {
    const parsed = parseGitHubRelease(rel);
    if (parsed) {
      const existing = byVersion.get(parsed.version);
      if (!existing || parsed.items.length >= existing.items.length) {
        byVersion.set(parsed.version, parsed);
      }
    }
  }
  const cleanCurrent = currentVersion ? normalizeVersion(currentVersion) : '';
  return [...byVersion.values()].sort((a, b) => {
    if (a.version === cleanCurrent && b.version !== cleanCurrent) return -1;
    if (b.version === cleanCurrent && a.version !== cleanCurrent) return 1;
    return b.version.localeCompare(a.version, undefined, { numeric: true });
  });
}
