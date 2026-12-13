/**
 * @gundyagi/dsh-session-delete — Host half.
 *
 * Registers one exact Fetch route on the Connection service's shared `/api`
 * channel (browser authentication and the Host/Origin fence already apply).
 * Two actions share the route:
 *
 *   { sessionId, preview: true } → report the subagent descendants that a
 *   deletion would also remove (id, label, mode, activity, depth), no side effects.
 *
 *   { sessionId } → physically delete the session and its descendants.
 *
 * Removal runs in two phases per session:
 *
 *   windDown() — snapshot the header and, for a live session, run the canonical
 *     agent-loop teardown (stop activity, `cancel({ kind: 'disposed' })`,
 *     `whenIdle()`, `agent.scope.dispose()`, then leave the agent registry and
 *     the session store through their public registration APIs) and verify the
 *     session really left both registries. The sidebar list is the union of
 *     persisted logs and the live Session store, so a session that stays live
 *     keeps its row no matter what happened to the files.
 *
 *   finish() — close barrier, remove the log directory, verify it is gone,
 *     delete the projection-cache record through the storage domain table,
 *     clear the pinned/archived sets, and emit `api-session/removed`.
 *
 * The parent is wound down BEFORE any child is removed: a parent that cannot be
 * wound down fails the request without having destroyed children. Child
 * failures never block the rest and are reported back.
 *
 * Each attempt reports one structured record through `ctx.logger`, the Harness
 * logger this Host already uses, so diagnostics ride DSH's own output and this
 * package never writes a log file of its own.
 *
 * This module is intentionally free of bare package imports (the profile
 * installs this package as a link, so only node: builtins resolve from it);
 * every harness capability arrives through live service objects.
 *
 * @module @gundyagi/dsh-session-delete
 */
import { readdir, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";

/** Cordis plugin name used by loader diagnostics. */
const name = "session-delete";
/** Hard dependency: the Connection service owns the authenticated /api channel. */
const inject = ["connection"];

/**
 * Accepted session identities, as they appear on disk: top-level sessions are
 * `session-<uuid>` directories, while durable subagent sessions use the bare
 * `<uuid>` form. Both are strict UUID shapes, so no id can name a path.
 */
const SAFE_SESSION_ID = /^(?:session-)?[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
/** How long to wait for a live Agent to settle or dispose before giving up on it. */
const AGENT_SETTLE_TIMEOUT_MS = 10000;
/** Pause before the one Windows retry after a sharing-violation rm failure. */
const RM_RETRY_DELAY_MS = 400;
/** Pause before re-reading the live registries after a disposal. */
const LIVE_RECHECK_DELAY_MS = 250;
/** Cap on the descendant list one preview reports, so a huge tree cannot flood the UI. */
const PREVIEW_LIMIT = 200;
/** Events naming a failure the requester could not act on: reported as errors. */
const ERROR_EVENTS = new Set(["still-live", "rm-ineffective", "failed"]);
/** Events naming a degraded but survivable outcome: reported as warnings. */
const WARN_EVENTS = new Set(["rejected", "descendant-listing-failed", "child-failed", "cascade-partial"]);

/**
 * Report the subagent descendants of one session without changing anything.
 * @param ctx - plugin context supplying the subagent registry.
 * @param sessionId - the parent Session identity.
 * @returns the rows a cascade would remove, deepest first.
 */
async function previewSession(ctx, sessionId) {
    const entries = await listSubagentEntries(ctx, sessionId);
    return {
        descendants: entries.slice(0, PREVIEW_LIMIT).reverse().map((entry) => ({
            id: entry.id,
            ...(typeof entry.label === "string" && entry.label.length > 0 ? { label: entry.label } : {}),
            ...(typeof entry.mode === "string" ? { mode: entry.mode } : {}),
            ...(typeof entry.activity === "string" ? { activity: entry.activity } : {}),
            ...(typeof entry.depth === "number" ? { depth: entry.depth } : {}),
        })),
        truncated: entries.length > PREVIEW_LIMIT,
        total: entries.length,
    };
}

/**
 * Delete one session and every subagent descendant beneath it.
 * @param ctx - plugin context supplying harness services.
 * @param sessionId - the Session identity to delete.
 * @returns what happened, for the client to surface.
 */
async function deleteSession(ctx, sessionId) {
    // Snapshot the tree first: winding a session down detaches it from the
    // registry its catalog is read through.
    const descendants = await listSubagentEntries(ctx, sessionId);
    // Preflight the parent: if it cannot leave the live registries, fail here,
    // before a single child has been destroyed.
    const parentPlan = await windDown(ctx, sessionId, sessionId);
    const deletedChildren = [];
    const childFailures = [];
    // Reverse pre-order: every child precedes its own parent.
    for (const entry of [...descendants].reverse()) {
        try {
            const plan = await windDown(ctx, sessionId, entry.id);
            await finish(ctx, sessionId, entry.id, plan);
            deletedChildren.push(entry.id);
        } catch (error) {
            // One unrecoverable child must not strand the rest of the cascade.
            childFailures.push({ sessionId: entry.id, error: errorMessage(error) });
            logEvent(ctx, "child-failed", { sessionId, childId: entry.id, error: errorMessage(error) });
        }
    }
    const result = await finish(ctx, sessionId, sessionId, parentPlan);
    if (childFailures.length > 0) {
        logEvent(ctx, "cascade-partial", { sessionId, failures: childFailures.length });
    }
    return { ...result, deletedChildren, childFailures };
}

/**
 * Read the durable subagent descendants of one session. The service answers in
 * stable pre-order (parent before child).
 * @param ctx - plugin context supplying the subagent registry.
 * @param sessionId - the parent Session identity.
 * @returns descendant rows; empty when the catalog is unavailable.
 */
async function listSubagentEntries(ctx, sessionId) {
    const subagents = ctx.get("subagents");
    if (subagents === undefined || typeof subagents.listDescendants !== "function") return [];
    try {
        const entries = await subagents.listDescendants(sessionId);
        if (!Array.isArray(entries)) return [];
        return entries.filter((entry) =>
            entry !== null && typeof entry === "object"
            && entry.kind === "child"
            && typeof entry.id === "string"
            && SAFE_SESSION_ID.test(entry.id));
    } catch (error) {
        // A catalog that cannot be read leaves the parent deletion intact.
        logEvent(ctx, "descendant-listing-failed", { sessionId, error: errorMessage(error) });
        return [];
    }
}

/**
 * Take one session out of the live world without touching its files: snapshot
 * the stored header, run the canonical teardown when it is live, and verify it
 * left both registries. Throws when it would stay live — the caller then knows
 * its files must not be removed yet.
 * @param ctx - plugin context supplying harness services.
 * @param sessionId - the requested Session identity (for diagnostics).
 * @param targetId - the Session identity this call winds down.
 * @returns the plan handed to {@link finish}: header, liveness, diagnostics.
 */
async function windDown(ctx, sessionId, targetId) {
    const persistence = ctx.get("sessionPersistence");
    const agents = ctx.get("agents");
    const steps = [];

    // Snapshot the header: it names the cwd that locates the log dir.
    let header;
    try {
        const snapshot = await persistence?.stat?.(targetId);
        header = snapshot?.header ?? snapshot?.meta;
        steps.push(header === undefined ? "stat=none" : `stat.cwd=${String(header.cwd)}`);
    } catch (error) {
        steps.push(`stat=failed(${errorMessage(error)})`);
    }

    const agent = agents?.get?.(targetId);
    const wasLive = agent !== undefined;
    steps.push(`live=${String(wasLive)}`);
    if (wasLive) {
        try { await ctx.parallel("workspace/session-stop", { sessionId: targetId }); } catch { /* providers optional */ }
        try { agent.cancel?.({ kind: "disposed" }); } catch (error) { steps.push(`cancel=${errorMessage(error)}`); }
        try {
            if (typeof agent.whenIdle === "function") await withTimeout(agent.whenIdle(), AGENT_SETTLE_TIMEOUT_MS);
        } catch (error) { steps.push(`whenIdle=${errorMessage(error)}`); }
        // agent-loop's own teardown ends with `await machine.scope.dispose()`.
        try {
            const scope = agent.scope;
            if (scope !== undefined && typeof scope.dispose === "function") await withTimeout(scope.dispose(), AGENT_SETTLE_TIMEOUT_MS);
            else if (agent.ctx !== undefined && typeof agent.ctx.dispose === "function") await withTimeout(agent.ctx.dispose(), AGENT_SETTLE_TIMEOUT_MS);
            else steps.push("dispose=no-scope-api");
        } catch (error) { steps.push(`dispose=${errorMessage(error)}`); }
        // The agent-loop teardown closure (which would call detachAgent/detachSession)
        // belongs to the owner fiber and is unreachable from the agent object, so
        // its last two steps are performed here through the public registry API:
        // leave the agent registry (emits `agent/disposed`), then leave the session
        // store (emits `session/disposed` → the JSONL writer closes and the session
        // controller broadcasts `api-session/removed`).
        const agentsRegistry = ctx.get("agents");
        const agentEntry = agentsRegistry?.store?.get?.(targetId);
        if (agentEntry !== undefined && typeof agentsRegistry.detachEntered === "function") {
            try { agentsRegistry.detachEntered(agentEntry); steps.push("detachAgent=ok"); }
            catch (error) { steps.push(`detachAgent=${errorMessage(error)}`); }
        } else if (agentsRegistry?.store === undefined) {
            steps.push("detachAgent=no-store-api");
        }
        const sessionStore = ctx.get("sessions");
        const sessionEntry = sessionStore?.store?.get?.(targetId);
        if (sessionEntry !== undefined) {
            try {
                if (typeof sessionEntry.detach === "function") sessionEntry.detach();
                else if (typeof sessionStore.detachEntered === "function") sessionStore.detachEntered(sessionEntry);
                steps.push("detachSession=ok");
            } catch (error) { steps.push(`detachSession=${errorMessage(error)}`); }
        }
        // The row returns on the next list pull unless the session really left
        // both registries.
        let stillLive = agents?.get?.(targetId) !== undefined || ctx.get("sessions")?.get?.(targetId) !== undefined;
        if (stillLive) {
            await delay(LIVE_RECHECK_DELAY_MS);
            stillLive = agents?.get?.(targetId) !== undefined || ctx.get("sessions")?.get?.(targetId) !== undefined;
        }
        if (stillLive) {
            logEvent(ctx, "still-live", { sessionId, targetId, steps });
            throw new Error(`session "${targetId}" is still live after disposal; the sidebar would list it again`);
        }
    }
    return { header, wasLive, steps };
}

/**
 * Remove one wound-down session's artifacts: close barrier, log directory
 * (verified gone), projection-cache record, workspace views, client notice.
 * @param ctx - plugin context supplying harness services.
 * @param sessionId - the requested Session identity (for diagnostics).
 * @param targetId - the Session identity this call removes.
 * @param plan - the outcome of {@link windDown} for this target.
 * @returns what happened for this one session.
 */
async function finish(ctx, sessionId, targetId, plan) {
    const persistence = ctx.get("sessionPersistence");
    const { header, wasLive, steps } = plan;

    // Close barrier so Windows file handles are gone before the directory rm.
    try { await persistence?.flush?.(); } catch { /* nothing to flush */ }

    const dir = await resolveSessionDir(persistence, targetId, header);
    steps.push(`dir=${dir ?? "none"}`);
    if (dir === undefined) {
        if (!wasLive) throw new Error(`session "${targetId}" not found`);
    } else {
        await rmWithRetry(dir);
        // A surviving directory means the rm did not take effect (handle held,
        // permissions, or a wrong path) — never report success for that.
        if (await isDirectory(dir)) {
            logEvent(ctx, "rm-ineffective", { sessionId, targetId, dir, steps });
            throw new Error(`session directory still exists after removal: ${dir}`);
        }
    }

    // Projection cache record: through the domain table so memory and disk agree.
    try {
        const domain = ctx.get("storageDomain")?.get?.("session_projcache");
        await domain?.table?.("sessions")?.delete?.(targetId);
    } catch (error) { steps.push(`projcache=${errorMessage(error)}`); }

    // Workspace registry views (pinned/archived sets) are idempotent to clear.
    try { await ctx.get("workspaceRegistry")?.unpinSession?.(targetId); } catch { /* already clear */ }
    try { await ctx.get("workspaceRegistry")?.unarchiveSession?.(targetId); } catch { /* already clear */ }

    // Cold deletions produce no host-side event; announce to every client.
    // Live ones may already have heard from the controller — removal is set
    // semantics on the client, so a duplicate is harmless.
    //
    // The root context is reached through its symbol. Cordis 4.0.0-rc.12
    // (`@deepseek-ai/cordis` 4.2.0 here) removed the `ctx.root` property: it now
    // reads as `undefined` instead of throwing, so the previous
    // `ctx.root ?? ctx` ALWAYS fell back to this plugin's own context. That made
    // the "root bus" emit a second copy of the `ctx.emit` below and left cold
    // deletions with no announcement on the bus the client listens to. Verified
    // against the running Cordis: `Context.root` is inherited through the
    // prototype chain, so this resolves to the true root from a plugin context,
    // an agent scope, and an isolated scope alike.
    const bus = ctx[Symbol.for("cordis.root")] ?? ctx;
    bus.emit("api-session/removed", targetId);
    ctx.emit("api-session/removed", targetId);
    logEvent(ctx, "deleted", { sessionId, targetId, wasLive, removedFiles: dir !== undefined, steps });
    return { deleted: true, wasLive, removedFiles: dir !== undefined };
}

/**
 * Resolve the session directory: the backend's `locate` when a header is
 * known and its directory exists, otherwise an exact-basename scan under the
 * persistence root.
 * @param persistence - the persistence service (optional).
 * @param sessionId - session identity naming the directory.
 * @param header - the stored header snapshot, when stat succeeded.
 * @returns the absolute directory, or undefined when nothing is on disk.
 */
async function resolveSessionDir(persistence, sessionId, header) {
    if (persistence !== undefined && header !== undefined && typeof persistence.locate === "function") {
        try {
            const located = persistence.locate(header);
            const path = located?.path;
            if (typeof path === "string" && path.length > 0) {
                const dir = dirname(path);
                if (await isDirectory(dir)) return dir;
            }
        } catch { /* fall back to the scan */ }
    }
    const root = persistence?.root;
    if (typeof root !== "string" || root.length === 0) return undefined;
    try {
        for (const entry of await readdir(root, { withFileTypes: true })) {
            if (!entry.isDirectory()) continue;
            const candidate = join(root, entry.name, sessionId);
            if (await isDirectory(candidate)) return candidate;
        }
    } catch { /* unreadable root: report not found */ }
    return undefined;
}

/** True when the path exists and is a directory. */
async function isDirectory(path) {
    try { return (await stat(path)).isDirectory(); } catch { return false; }
}

/** rm -rf with one delayed retry for Windows sharing violations during teardown. */
async function rmWithRetry(dir) {
    try { await rm(dir, { recursive: true, force: true }); }
    catch {
        await new Promise((resolve) => { setTimeout(resolve, RM_RETRY_DELAY_MS); });
        await rm(dir, { recursive: true, force: true });
    }
}

/** Race one operation against a wall clock; rejection names the timeout. */
function withTimeout(operation, ms) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { reject(new Error(`timed out after ${String(ms)}ms`)); }, ms);
        Promise.resolve(operation).then(
            (value) => { clearTimeout(timer); resolve(value); },
            (error) => { clearTimeout(timer); reject(error); },
        );
    });
}

/** Sleep helper used between live-registry rechecks. */
function delay(ms) {
    return new Promise((resolve) => { setTimeout(resolve, ms); });
}

/** Error message extraction that never throws. */
function errorMessage(error) {
    return error instanceof Error ? error.message : String(error);
}

/**
 * Report one diagnostic record through `ctx.logger` — the Harness logger the
 * Host itself uses — so output rides DSH's own channel (the Host terminal, or
 * the Desktop host's stdout) instead of a file beside this module.
 *
 * The event name selects the severity: a healthy deletion is `info`, a
 * survivable degradation is a warning, and an unactionable failure is an error.
 * @param ctx - plugin context carrying the logger service.
 * @param event - outcome name, one of the sets declared with the log constants.
 * @param fields - structured facts appended to the message as JSON.
 */
function logEvent(ctx, event, fields = {}) {
    const level = ERROR_EVENTS.has(event) ? "error" : WARN_EVENTS.has(event) ? "warn" : "info";
    try {
        // `%o` renders the facts as JSON, matching the previous line format.
        ctx.logger?.[level]?.("session-delete: %s %o", event, fields);
    } catch { /* diagnostics are best effort */ }
}

/** JSON Response helper for the Fetch route. */
function jsonResponse(value, status) {
    return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}

/** Register the authenticated POST /api/session-delete Fetch route. */
function apply(ctx) {
    const dispose = ctx.connection.fetch.register({
        path: "/api/session-delete",
        methods: ["POST"],
        requestBody: "buffered",
        fetch: async (request) => {
            let body;
            try { body = await request.json(); } catch { body = undefined; }
            const sessionId = body?.sessionId;
            if (typeof sessionId !== "string" || !SAFE_SESSION_ID.test(sessionId)) {
                logEvent(ctx, "rejected", { reason: "invalid sessionId", sessionId: typeof sessionId === "string" ? sessionId : typeof sessionId });
                return jsonResponse({ ok: false, error: "invalid sessionId" }, 400);
            }
            try {
                if (body?.preview === true) return jsonResponse({ ok: true, ...await previewSession(ctx, sessionId) });
                // `finish()` reports the `deleted` record, steps included.
                return jsonResponse({ ok: true, ...await deleteSession(ctx, sessionId) });
            } catch (error) {
                const message = errorMessage(error);
                logEvent(ctx, "failed", { sessionId, error: message });
                return jsonResponse({ ok: false, error: message }, 500);
            }
        }
    });
    ctx.effect(() => dispose, "session-delete: fetch route");
}

export { apply, inject, name };
