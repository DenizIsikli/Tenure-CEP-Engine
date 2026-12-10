import fs from "node:fs";
import http from "node:http";
import { Moddle } from "moddle";
import { Reader } from "moddle-xml";
import { moddleToDCR } from "./vendor/dcr-js/dcr-engine/src/graphConversion.ts";
import { executeS, isEnabledS } from "./vendor/dcr-js/dcr-engine/src/executionEngine.ts";

const SIDDHI = process.env.SIDDHI_URL ?? "http://localhost:8006/dcr-events";
const LOG_FILE = process.env.LOG_FILE; // optional, e.g. ~/Desktop/p4_proof_log.txt

// Append one line to the shared proof log (only if LOG_FILE is set), e.g.
// "2026-11-24 20:43:31 [PAIS] executed event | case=case1 event=..."
function log(label: string, fields: Record<string, unknown> = {}) {
    if (!LOG_FILE) return;
    const details = Object.entries(fields)
        .map(([k, v]) => `${k}=${v}`)
        .join(" ");
    const time = new Date().toISOString().slice(0, 19).replace("T", " ");
    fs.appendFileSync(LOG_FILE, `${time} [PAIS] ${label}${details ? " | " + details : ""}\n`);
}
const DAY = 86_400_000;

// Load the DCR moddle packages (the XML schema of processdoctor) and parse the TO-BE model
const res = "./vendor/dcr-js/modeler/lib/moddle/resources/";
const pkgs: any = {};
for (const f of fs.readdirSync(res)) {
    const j = JSON.parse(fs.readFileSync(res + f, "utf8"));
    pkgs[j.prefix] = j;
}
const xml = fs.readFileSync("p4_career_advancement_tobe.xml", "utf8");
const model: any = await new Reader(new Moddle(pkgs)).fromXML(xml, "dcr:Definitions");
const els: any[] = [];
// Turn the parsed model into the element registry that dcr-js' moddleToDCR expects:
// every event/nesting becomes an element with children, every relation a separate element
const wrap = (bo: any): any => {
    const kids = bo.boardElements || [];
    const el = {
        id: bo.id,
        type: bo.$type,
        businessObject: bo,
        children: kids.filter((c: any) => c.$type !== "dcr:Relation").map(wrap),
    };
    els.push(el);
    kids.filter((c: any) => c.$type === "dcr:Relation").forEach((r: any) =>
        els.push({ id: r.id, type: r.$type, businessObject: r }),
    );
    return el;
};
wrap(model.rootElement.rootElements[0]);
// Minimal stand-in for the modeler's element registry, used by moddleToDCR
const registry = { filter: (f: any) => els.filter(f), get: (id: string) => els.find((e) => e.id === id) };
// Role of every event (e.g. "Case system", "Employee"), used for automation and the XES log
const role: Record<string, string> = Object.fromEntries(
    els.filter((e) => e.type === "dcr:Event").map((e) => [e.id, e.businessObject.role]),
);

// One case = one tenure-track employee
const cases: Record<string, { authorId: string; g: any; now: Date; log: any[] }> = {};

const lastBlocked: Record<string, string> = {}; // avoid logging the same refusal repeatedly

// Try to execute event `ev` in case `id`.
// If the DCR rules do not allow it, the refusal (with the violated rule) is logged and returned.
// Otherwise the event is executed, stored for the XES log, reported to Siddhi (PAIS -> CEP),
// and any Case system events that became due are executed afterwards.
async function execute(id: string, ev: string) {
    const c = cases[id];
    const st = isEnabledS(ev, c.g, c.g.subProcessMap[ev] ?? c.g, {}, c.now);
    if (!st.enabled) {
        if (lastBlocked[id + ev] !== st.msg) {
            lastBlocked[id + ev] = st.msg;
            log("refused event (DCR rule)", { case: id, event: c.g.labelMap[ev] ?? ev, reason: st.msg });
        }
        return st;
    }
    delete lastBlocked[id + ev];
    executeS(ev, c.g, {}, c.now);
    const label = c.g.labelMap[ev];
    c.log.push({ label, role: role[ev], time: c.now.toISOString() });
    console.log(`[${id}] ${c.now.toISOString().slice(0, 10)} ${label}`);
    log("executed event", { case: id, event: label, role: role[ev], simTime: c.now.toISOString().slice(0, 10) });
    fetch(SIDDHI, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ event: { caseId: id, authorId: c.authorId, activity: ev, label } }),
    })
        .then(() => log("sent event to Siddhi", { case: id, event: label }))
        .catch(() => console.log("Siddhi not reachable"));
    await autoRun(id);
    return st;
}

// The case system executes its own timer and check events when they are due:
// it runs the first Case system event that is included, pending and enabled
// ("update" is excluded, as it is only triggered by Siddhi)
async function autoRun(id: string) {
    const c = cases[id];
    for (const e of c.g.events)
        if (
            role[e] === "Case system" &&
            e !== "update" &&
            c.g.marking.included.has(e) &&
            c.g.marking.pending.has(e) &&
            isEnabledS(e, c.g, c.g.subProcessMap[e] ?? c.g, {}, c.now).enabled
        )
            return execute(id, e);
}

// Build an XES event log with one trace per case and one event per executed activity
// (activity, role and simulated timestamp), used for conformance checking in processdoctor
function xes() {
    // Format one stored log entry as an XES <event>
    const ev = (l: any) =>
        `<event><string key="concept:name" value="${l.label}"/><string key="org:resource" value="${l.role}"/><string key="role" value="${l.role}"/>` +
        `<date key="time:timestamp" value="${l.time}"/></event>`;
    return (
        '<?xml version="1.0" encoding="UTF-8"?>\n<log xes.version="1.0" xmlns="http://www.xes-standard.org/">\n' +
        Object.entries(cases)
            .map(
                ([id, c]) => `<trace><string key="concept:name" value="${id}"/>\n${c.log.map(ev).join("\n")}\n</trace>`,
            )
            .join("\n") +
        "\n</log>\n"
    );
}

// REST API: one handler that routes on the URL
//   POST /cases                      create a case (one tenure-track employee)
//   POST /cases/{id}/events/{event}  execute an event (200) or refuse it (409)
//   POST /cases/{id}/advance         advance the simulated clock by {days}
//   POST /research-output            called by Siddhi when a new publication arrives (CEP -> PAIS)
//   GET  /log.xes                    export the event log
//   GET  /health                     used by Docker Compose to know the PAIS is up
http.createServer(async (req, res) => {
    let body = "";
    for await (const d of req) body += d;
    const b = body ? (JSON.parse(body).event ?? JSON.parse(body)) : {};
    const [a, id, kind, ev] = (req.url ?? "").split("/").filter(Boolean);
    // Send a JSON (or plain text) response with the given status code
    const reply = (code: number, data: any) => {
        res.writeHead(code);
        res.end(typeof data === "string" ? data : JSON.stringify(data) + "\n");
    };
    if (a === "health") return reply(200, { ok: true });
    if (a === "cases" && !id) {
        // POST /cases {caseId, authorId, start}
        cases[b.caseId] = { authorId: b.authorId, g: moddleToDCR(registry), now: new Date(b.start), log: [] };
        log("created case", { case: b.caseId, author: b.authorId, start: b.start });
        return reply(201, { created: b.caseId });
    }
    if (a === "research-output") {
        // from Siddhi
        log("received research output from Siddhi", { author: b.authorId, work: b.workId });
        for (const [cid, c] of Object.entries(cases)) if (c.authorId === b.authorId) await execute(cid, "update");
        return reply(200, { ok: true });
    }
    if (a === "log.xes") return reply(200, xes()); // event log for processdoctor
    if (a === "cases" && cases[id] && kind === "events") {
        // POST /cases/{id}/events/{event}
        const st = await execute(id, ev);
        return st.enabled ? reply(200, { executed: ev }) : reply(409, { blocked: st.msg });
    }
    if (a === "cases" && cases[id] && kind === "advance") {
        // POST /cases/{id}/advance {days}
        for (let i = 0; i < b.days; i++) {
            cases[id].now = new Date(cases[id].now.getTime() + DAY);
            await autoRun(id);
        }
        log("advanced case clock", { case: id, days: b.days, simTime: cases[id].now.toISOString().slice(0, 10) });
        return reply(200, { now: cases[id].now });
    }
    reply(404, { error: "unknown" });
}).listen(8090, () => console.log("DCR PAIS on http://localhost:8090"));
