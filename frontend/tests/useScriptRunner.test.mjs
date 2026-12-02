import { after, before, describe, it } from "node:test"
import assert from "node:assert/strict"
import crypto from "node:crypto"
import vm from "node:vm"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { createServer } from "vite"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const frontendRoot = path.resolve(__dirname, "..")

let viteServer
let runScript
let runPreRequestScript
let applyMutatedRequestToSendConfig

const origCreateObjectURL = URL.createObjectURL
const origRevokeObjectURL = URL.revokeObjectURL
const origWorker = globalThis.Worker
const blobStore = new Map()

function installWorkerVmShim() {
    let seq = 0
    URL.createObjectURL = (blob) => {
        const url = `blob:test-${++seq}`
        blobStore.set(url, blob)
        return url
    }
    URL.revokeObjectURL = (url) => {
        blobStore.delete(url)
    }
    globalThis.Worker = class VmWorker {
        constructor(url) {
            this.url = url
            this.onmessage = null
            this.onerror = null
            this.terminated = false
        }

        async postMessage(payload) {
            try {
                const blob = blobStore.get(this.url)
                if (!blob) throw new Error("Missing blob for worker URL")
                const code = await blob.text()
                const selfObj = {
                    console: {
                        log: () => {},
                        error: () => {},
                        warn: () => {},
                        info: () => {},
                    },
                    crypto,
                    navigator: { userAgent: "TestAgent" },
                    fetch: () => {},
                    XMLHttpRequest: function () {},
                    WebSocket: function () {},
                    EventSource: function () {},
                    WebTransport: function () {},
                    BroadcastChannel: function () {},
                    Worker: function () {},
                    SharedWorker: function () {},
                    importScripts: () => {},
                    indexedDB: {},
                    caches: {},
                    postMessage: (msg) => {
                        if (!this.terminated && typeof this.onmessage === "function") {
                            this.onmessage({ data: structuredClone(msg) })
                        }
                    },
                }
                selfObj.self = selfObj
                const context = vm.createContext(selfObj)
                vm.runInContext(code, context)
                if (typeof selfObj.onmessage !== "function") {
                    throw new Error("Worker did not register self.onmessage")
                }
                selfObj.onmessage({ data: structuredClone(payload) })
            } catch (err) {
                if (!this.terminated && typeof this.onerror === "function") {
                    this.onerror({ message: err instanceof Error ? err.message : String(err) })
                }
            }
        }

        terminate() {
            this.terminated = true
        }
    }
}

before(async () => {
    installWorkerVmShim()
    viteServer = await createServer({
        root: frontendRoot,
        server: { middlewareMode: true },
        appType: "custom",
        logLevel: "silent",
    })
    const runnerMod = await viteServer.ssrLoadModule("/src/layout/hooks/useScriptRunner.ts")
    const sendMod = await viteServer.ssrLoadModule("/src/layout/hooks/useSendRequest.ts")
    runScript = runnerMod.runScript
    runPreRequestScript = runnerMod.runPreRequestScript
    applyMutatedRequestToSendConfig = sendMod.applyMutatedRequestToSendConfig
})

after(async () => {
    URL.createObjectURL = origCreateObjectURL
    URL.revokeObjectURL = origRevokeObjectURL
    globalThis.Worker = origWorker
    if (viteServer) await viteServer.close()
})

const baseRequest = () => ({
    id: "req-1",
    name: "Get User",
    method: "GET",
    url: {
        raw: "https://api.example.com/users/:id?active=true",
        host: ["api", "example", "com"],
        path: ["users", ":id"],
        query: [{ id: "q1", key: "active", value: "true" }],
        variable: [{ id: "v1", key: "id", value: "42" }],
    },
    headers: [{ id: "h1", key: "Accept", value: "application/json" }],
    query: [{ id: "q1", key: "active", value: "true" }],
    body: { mode: "raw", raw: '{"hello":"world"}' },
    script: "",
    version: "1.0",
})

describe("apitester script runner parity with apitester-desktop", () => {
    it("supports Postman variable scopes, replaceIn, pm.info, CryptoJS, and postman-collection require", async () => {
        const out = await runPreRequestScript({
            script: `
                const CryptoJS = require('crypto-js');
                const { Url, HeaderList, RequestAuth, RequestBody } = require('postman-collection');
                pm.collectionVariables.set('token', 'abc123');
                pm.globals.set('gKey', 'gVal');
                assertCond = pm.variables.has('token') && pm.environment.get('base') === 'https://api.example.com';
                pm.environment.unset('removeMe');
                const replaced = pm.variables.replaceIn('{{base}}/{{token}}');
                const hash = CryptoJS.SHA256('hello').toString();
                const parsed = new Url('https://sub.example.com:8443/v1/items?a=1#frag');
                const hl = new HeaderList(null, 'X-A: 1\\nX-B: 2');
                const ra = new RequestAuth();
                ra.use('bearer', { token: 't1' });
                const rb = new RequestBody({ mode: 'raw', raw: 'ok' });
                return {
                    assertCond,
                    replaced,
                    hashLen: hash.length,
                    info: pm.info,
                    host: parsed.getHost(),
                    port: parsed.port,
                    path: parsed.getPath(),
                    hlVal: hl.get('x-b'),
                    authType: ra.type,
                    bodyEmpty: rb.isEmpty(),
                };
            `,
            request: baseRequest(),
            variables: { base: "https://api.example.com", removeMe: "old" },
        })

        assert.equal(out.mutations.token, "abc123")
        assert.equal(out.mutations.gKey, "gVal")
        assert.equal(out.mutations.removeMe, null)
        assert.deepEqual(out.result, {
            assertCond: true,
            replaced: "https://api.example.com/abc123",
            hashLen: 64,
            info: {
                eventName: "prerequest",
                iteration: 0,
                iterationCount: 1,
                requestName: "Get User",
                requestId: "req-1",
            },
            host: "sub.example.com",
            port: "8443",
            path: "/v1/items",
            hlVal: "2",
            authType: "bearer",
            bodyEmpty: false,
        })
    })

    it("supports mutating pm.request (headers, url, query, body, auth) and applying to send config", async () => {
        const pre = await runPreRequestScript({
            script: `
                pm.request.method = 'POST';
                pm.request.headers.upsert({ key: 'X-Trace', value: '{{traceId}}' });
                pm.request.url.update('https://override.example.com/v2/users/:id?filter=open');
                pm.request.url.addQueryParams({ page: '2' });
                pm.request.auth.use('bearer', { token: '{{authToken}}' });
                pm.request.body.update({
                    mode: 'urlencoded',
                    urlencoded: [{ key: 'grant_type', value: 'client_credentials' }]
                });
            `,
            request: baseRequest(),
            variables: { traceId: "tr-99", authToken: "sec-tok" },
        })

        assert.equal(pre.request.method, "POST")
        assert.equal(pre.request.url.raw, "https://override.example.com/v2/users/:id?filter=open&page=2")
        assert.equal(pre.request.auth?.type, "bearer")

        const sendCfg = applyMutatedRequestToSendConfig(
            {
                baseUrl: "https://api.example.com",
                endpoint: "/users/42",
                method: "GET",
                headers: [],
                requestParams: [],
                contentType: "",
            },
            pre.request,
            { traceId: "tr-99", authToken: "sec-tok" },
            "https://api.example.com/users/42"
        )

        assert.equal(sendCfg.method, "POST")
        assert.equal(sendCfg.baseUrl, "https://override.example.com")
        assert.equal(sendCfg.endpoint, "/v2/users/:id?filter=open&page=2")
        assert.equal(sendCfg.contentType, "application/x-www-form-urlencoded")
        assert.equal(sendCfg.raw, "grant_type=client_credentials")
        assert.equal(sendCfg.headers.find((h) => h.key === "X-Trace")?.value, "tr-99")
        assert.equal(sendCfg.headers.find((h) => h.key === "Authorization")?.value, "Bearer sec-tok")
        assert.deepEqual(
            sendCfg.requestParams.map((p) => [p.key, p.value]),
            [["filter", "open"], ["page", "2"]]
        )
    })

    it("supports pm.execution.skipRequest and pm.execution.setNextRequest", async () => {
        const pre = await runPreRequestScript({
            script: `
                pm.execution.skipRequest();
                pm.execution.setNextRequest('NextStep');
            `,
            request: baseRequest(),
            variables: {},
        })

        assert.equal(pre.skipRequest, true)
        assert.equal(pre.nextRequest, "NextStep")
    })

    it("supports post-request pm.response, pm.test, pm.expect, jsonSchema, request global, and non-strict mode", async () => {
        const out = await runScript({
            script: `
                implicitGlobal = 'allowed';
                pm.test('status and headers', () => {
                    pm.response.to.have.status(200);
                    pm.response.to.be.ok;
                    pm.response.to.have.header('Content-Type', 'application/json');
                    pm.expect(pm.response.responseSize).to.equal(28);
                    pm.expect(pm.response.text()).to.equal('{"id":1,"email":"a@b.com"}');
                });
                pm.test('json body and schema', () => {
                    const body = pm.response.json();
                    pm.expect(body).to.have.property('id', 1);
                    pm.response.to.have.jsonSchema({
                        type: 'object',
                        required: ['id', 'email'],
                        properties: {
                            id: { type: 'integer', minimum: 1 },
                            email: { type: 'string', format: 'email' }
                        }
                    });
                    pm.expect(request.method).to.equal('GET');
                    pm.expect(implicitGlobal).to.equal('allowed');
                });
                pm.test('intentional failure does not abort', () => {
                    pm.expect(1).to.equal(2);
                });
            `,
            request: baseRequest(),
            response: {
                rawRequest: "",
                responseTime: 15,
                responseSize: "0.03",
                responseSizeBytes: 28,
                protocol: "HTTP/1.1",
                statusCode: 200,
                statusText: "OK",
                data: { id: 1, email: "a@b.com" },
                rawText: '{"id":1,"email":"a@b.com"}',
                contentType: "application/json",
                headers: { "Content-Type": "application/json" },
            },
            variables: {},
        })

        assert.equal(out.tests?.length, 3)
        assert.equal(out.tests?.[0].passed, true)
        assert.equal(out.tests?.[1].passed, true)
        assert.equal(out.tests?.[2].passed, false)
        assert.match(out.tests?.[2].error ?? "", /Expected 1 to equal 2/)
        assert.ok(out.logs.some((l) => l.message === "PASS: status and headers"))
        assert.ok(out.logs.some((l) => l.message.startsWith("FAIL: intentional failure")))
        assert.equal(Array.isArray(out.result), true)
    })

    it("supports path variables, basic/apikey auth, graphql body, error propagation, and readOnly response body", async () => {
        const pre = await runPreRequestScript({
            script: `
                pm.request.url.variables.upsert({ key: 'id', value: '99' });
                pm.request.auth.use('apikey', { key: 'X-Api-Key', value: 'k-123', in: 'header' });
                pm.request.body.update({
                    mode: 'graphql',
                    graphql: { query: 'query { user(id: 99) { name } }', variables: '{"flag":true}' }
                });
            `,
            request: baseRequest(),
            variables: {},
        })

        const sendCfg = applyMutatedRequestToSendConfig(
            {
                baseUrl: "https://api.example.com",
                endpoint: "/users/:id",
                method: "GET",
                headers: [],
                requestParams: [],
                contentType: "",
            },
            pre.request,
            {},
            "https://api.example.com/users/:id?active=true"
        )

        assert.equal(sendCfg.endpoint, "/users/99")
        assert.equal(sendCfg.headers.find((h) => h.key === "X-Api-Key")?.value, "k-123")
        assert.equal(sendCfg.contentType, "application/json")
        assert.equal(sendCfg.raw, JSON.stringify({ query: "query { user(id: 99) { name } }", variables: { flag: true } }))

        // Post-request body should be frozen/readOnly
        const post = await runScript({
            script: `
                pm.request.body.update('mutated');
                pm.expect(pm.request.body.raw).to.equal('{"hello":"world"}');
                pm.response.to.have.body(/hello/);
                return pm.request.body.raw;
            `,
            request: baseRequest(),
            response: {
                rawRequest: "",
                responseTime: 5,
                responseSize: "0.02",
                protocol: "HTTP/1.1",
                statusCode: 200,
                statusText: "OK",
                data: { msg: "hello" },
                rawText: '{"msg":"hello"}',
                contentType: "application/json",
                headers: {},
            },
            variables: {},
        })
        assert.equal(post.result, '{"hello":"world"}')

        // Uncaught script errors reject with error message
        await assert.rejects(
            () => runScript({
                script: `throw new Error('boom');`,
                response: {
                    rawRequest: "",
                    responseTime: 0,
                    responseSize: "0",
                    protocol: "HTTP/1.1",
                    statusCode: 200,
                    statusText: "OK",
                    data: null,
                },
                variables: {},
            }),
            /boom/
        )
    })

    it("keeps sandbox lockdown active (blocks fetch/XHR/WebSocket/importScripts and freezes navigator)", async () => {
        const out = await runPreRequestScript({
            script: `
                return {
                    hasFetch: typeof fetch !== 'undefined',
                    hasXHR: typeof XMLHttpRequest !== 'undefined',
                    hasWS: typeof WebSocket !== 'undefined',
                    hasImportScripts: typeof importScripts !== 'undefined',
                    ua: navigator.userAgent,
                };
            `,
            request: baseRequest(),
            variables: {},
        })

        assert.deepEqual(out.result, {
            hasFetch: false,
            hasXHR: false,
            hasWS: false,
            hasImportScripts: false,
            ua: "ApitesterSandbox",
        })
    })
})
