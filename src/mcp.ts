// MCP stdio server. stdout carries the protocol only; never console.log here.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { listRuns, loadRun, requestStop, resumeRun, startRun, summarize } from "./loop/run";
import { shutdown } from "./driver/cua";

const json = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] });
const safe = <A>(fn: (args: A) => Promise<unknown>) => async (args: A) => {
  try {
    return json(await fn(args));
  } catch (e) {
    return { ...json({ error: e instanceof Error ? e.message : String(e) }), isError: true };
  }
};

export async function serveMcp(): Promise<void> {
  const server = new McpServer({ name: "jevdrive", version: "0.0.0" });

  server.registerTool(
    "run_task",
    {
      title: "Run a GUI task with Jev",
      description:
        "Operate a native app or a browser tab (Chrome, Brave, Edge, ...) toward a goal using cheap, fast step-by-step decisions (TypeSafe Jev) and Cua Driver. " +
        "Use for click-heavy work: navigating settings, buttons, lists, links, pages. Jev never types text: when a step needs " +
        "text, or Jev is unsure, the run returns status 'handoff' with the steps so far, the top candidates and a screenshot. " +
        "Model-only completion returns 'unverified' with the final view. Supply `success` if you know the exact UI condition that proves completion; a match returns 'done'. " +
        "If the task needs text you already know (a search term, form values), pass it in `inputs`: Jev types it when the right field appears, with no handoff. " +
        "Call resume when needed, with `type` to enter text or `guidance` to clarify what's missing. " +
        "Native app: pass `app`. Browser: pass `url` (and optionally `browser`).",
      inputSchema: {
        goal: z
          .string()
          .min(1)
          .describe(
            "The end state, in plain words: what should be true when the task is done. Not a list of clicks. " +
              "Good: 'The gym playlist is open in Spotify', 'Calculator shows the result of 6 + 9'. " +
              "Bad: 'Click Home, then click gym', 'Press 6, +, 9, ='.",
          ),
        app: z.string().optional().describe("Native app: display name (e.g. 'Calculator') or bundle id. A Chromium browser name ('Brave', 'Chrome', 'Edge') means a browser run in that browser."),
        url: z.string().optional().describe("Browser runs: open this URL first."),
        browser: z
          .enum(["isolated", "mine"])
          .optional()
          .describe("Browser runs: 'isolated' = a fresh profile with no logins (default with url); 'mine' = your running browser with its logins (url opens in a new tab)."),
        window: z.string().optional().describe("Part of the window title, when there are several windows. Default: the frontmost one."),
        success: z.union([
          z.object({ window_title_is: z.string().min(1) }).strict(),
          z.object({ url_is: z.string().url() }).strict(),
        ]).optional().describe("Optional final-state check, not an action or destination to open directly. Supply an exact title or browser URL only if it proves the goal."),
        inputs: z.array(z.object({
          text: z.string().min(1).describe("Exact text to type, e.g. the search term from the user's request."),
          field: z.string().optional().describe("Field name as shown on screen, if you know it. Omit to let Jev pick the visible field."),
          submit: z.boolean().optional().describe("Press Enter after typing. Omit to let Jev decide."),
        })).max(10).optional().describe(
          "Text the task needs, typed once each when a matching field is visible. Jev never invents text; this is how you give it. " +
            "Not for passwords or secrets: inputs are sent to Jev and saved in the run log.",
        ),
        max_steps: z.number().int().min(1).max(50).optional().describe("Step budget for this call. Default 12."),
      },
    },
    safe(async ({ goal, app, url, browser, window, success, inputs, max_steps }) =>
      summarize(await startRun({ goal, app, url, browser, window, success, inputs, options: { maxSteps: max_steps } })),
    ),
  );

  server.registerTool(
    "resume",
    {
      title: "Resume a run",
      description:
        "Continue a handoff, or correct unverified completion by giving `guidance` about what is still missing. " +
        "Optionally supply `type` to enter exact text. For native apps you may instead act yourself with cua-driver, then resume.",
      inputSchema: {
        run_id: z.string().min(1),
        type: z
          .object({
            text: z.string().describe("The exact text to type. Jev never invents text; it comes from you."),
            field: z.string().optional().describe("Field name as shown on screen (e.g. 'Search Wikipedia'). Default: the only / focused field."),
            submit: z.boolean().optional().describe("Press Enter after typing."),
            secret: z.boolean().optional().describe("Type only, then hand off permanently without sending the result screen to Jev or capturing it. Clear sensitive content before starting a new run."),
          })
          .optional(),
        guidance: z.string().optional().describe("Short note for Jev, e.g. 'the search results are open; pick the official site'."),
        max_steps: z.number().int().min(1).max(50).optional(),
      },
    },
    safe(async ({ run_id, type, guidance, max_steps }) =>
      summarize(await resumeRun(run_id, { guidance, type }, { maxSteps: max_steps })),
    ),
  );

  server.registerTool(
    "status",
    {
      title: "Run status",
      description: "Current state of a run. Without run_id, lists recent run ids.",
      inputSchema: { run_id: z.string().optional() },
    },
    safe(async ({ run_id }) => (run_id ? summarize(await loadRun(run_id)) : { recent_runs: await listRuns() })),
  );

  server.registerTool(
    "stop",
    {
      title: "Stop a run",
      description: "Ask a running run to stop before its next step.",
      inputSchema: { run_id: z.string().min(1) },
    },
    safe(async ({ run_id }) => {
      await requestStop(run_id);
      return { run_id, stop_requested: true };
    }),
  );

  const transport = new StdioServerTransport();
  transport.onclose = () => void shutdown();
  await server.connect(transport);
}
