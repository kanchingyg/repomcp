import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { detectRepo } from "../src/surface/detect.js";
import { findStaticRoutes } from "../src/surface/routes.js";

function repo(files: Record<string, string>): string {
    const d = mkdtempSync(join(tmpdir(), "repomcp-r-"));
    for (const [f, text] of Object.entries(files)) {
        mkdirSync(dirname(join(d, f)), { recursive: true });
        writeFileSync(join(d, f), text);
    }
    return d;
}
const keys = async (d: string) => (await findStaticRoutes(d)).map((r) => `${r.method} ${r.path}`).sort();

describe("static route scan", () => {
    it("ignores routes shown in comments and docstrings", async () => {
        const d = repo({ "lib/a.js": "/**\n * app.get('/user/:id', fn)\n */\n// app.post('/x', fn)\n", "a.py": '"""\n@app.get("/doc")\n"""\n' });
        expect(await keys(d)).toEqual([]);
    });
    it("finds FastAPI routes with the router prefix and Flask routes with methods", async () => {
        const d = repo({
            "backend/items.py": 'router = APIRouter(prefix="/items")\n@router.get("/")\ndef a(): ...\n@router.delete("/{id}")\ndef b(): ...\n',
            "backend/flask_app.py": 'from flask import Flask\n@bp.route("/ping")\ndef p(): ...\n@bp.route("/save", methods=["POST", "PUT"])\ndef s(): ...\n',
        });
        expect(await keys(d)).toEqual(["DELETE /items/{id}", "GET /items/", "GET /ping", "POST /save", "PUT /save"]);
    });
    it("finds routes on any receiver of a router library and Astro/SvelteKit file routes", async () => {
        const d = repo({
            "src/users.ts": "import { Hono } from 'hono';\nconst users = new Hono();\nusers.get('/list', c => c);\nusers.post('/new', c => c);\n",
            "src/pages/api/book.ts": "export const POST = async () => {};\n",
            "src/pages/api/items/[id].ts": "export async function GET() {}\n",
            "src/routes/health/+server.ts": "export function GET() {}\n",
        });
        expect(await keys(d)).toEqual(["GET /api/items/{id}", "GET /health", "GET /list", "POST /api/book", "POST /new"]);
    });
});

describe("app vs api", () => {
    const ui = Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`frontend/c${i}.tsx`, "export {}"]));
    it("treats a backend apart from the UI as an API", async () => {
        const d = repo({ ...ui, "backend/r.py": 'router = APIRouter()\n@router.get("/a")\n@router.get("/b")\n@router.get("/c")\n' });
        const v = await detectRepo(d);
        expect(v.kind).toBe("api");
        expect(v.primary?.tools).toHaveLength(3);
    });
    it("keeps a GUI app with its own routes as not a fit", async () => {
        const d = repo({ ...Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`src/c${i}.tsx`, "export {}"])), "src/api.ts": "import { Hono } from 'hono';\nconst a = new Hono();\na.get('/a', c=>c);a.get('/b', c=>c);a.get('/c', c=>c);\n" });
        const v = await detectRepo(d);
        expect(v.kind).toBe("app");
        expect(v.fit).toBe(false);
        expect(v.skipped[0].kind).toBe("routes");
    });
});

describe("settings getters are not routes", () => {
    it("ignores app.get('setting name') calls", async () => {
        const d = repo({ "lib/x.js": "const express = require('express');\napp.get('query parser fn');\napp.get('/real', h);\n" });
        expect(await keys(d)).toEqual(["GET /real"]);
    });
});
