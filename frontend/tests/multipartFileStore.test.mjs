import { after, before, describe, it } from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { createServer } from "vite"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const frontendRoot = path.resolve(__dirname, "..")

let viteServer
let uploadServer
let uploadBaseUrl
let lastCapturedBody = null
let lastCapturedContentType = null
let capturedCount = 0

before(async () => {
    uploadServer = http.createServer((req, res) => {
        const chunks = []
        req.on("data", (c) => chunks.push(c))
        req.on("end", () => {
            capturedCount++
            lastCapturedContentType = req.headers["content-type"] || ""
            lastCapturedBody = Buffer.concat(chunks).toString("utf8")
            res.setHeader("Content-Type", "application/json")
            res.end(JSON.stringify({ received: true }))
        })
    })
    await new Promise((resolve) => uploadServer.listen(0, "127.0.0.1", resolve))
    const addr = uploadServer.address()
    uploadBaseUrl = `http://127.0.0.1:${addr.port}`

    viteServer = await createServer({
        root: frontendRoot,
        server: { middlewareMode: true },
        appType: "custom",
        logLevel: "silent",
    })

    // In Node, axios's xhr adapter is absent and its http adapter lacks responseType:"blob".
    // Bridge axios.defaults.adapter to Node 22's native fetch so real multipart bytes hit uploadServer.
    const { axios } = await viteServer.ssrLoadModule("/src/config/axios.ts")
    axios.defaults.adapter = async (cfg) => {
        const target = `${cfg.baseURL || ""}${cfg.url || ""}`
        const headers = {}
        if (cfg.headers) {
            const plain = typeof cfg.headers.toJSON === "function" ? cfg.headers.toJSON() : cfg.headers
            for (const [k, v] of Object.entries(plain)) {
                if (cfg.data instanceof FormData && k.toLowerCase() === "content-type") continue
                if (v !== undefined && v !== null) headers[k] = String(v)
            }
        }
        const res = await fetch(target, {
            method: cfg.method || "GET",
            headers,
            body: cfg.data,
        })
        const ab = await res.arrayBuffer()
        const blob = new Blob([ab], { type: res.headers.get("content-type") || "" })
        const resHeaders = {}
        res.headers.forEach((v, k) => {
            resHeaders[k] = v
        })
        return {
            data: blob,
            status: res.status,
            statusText: res.statusText,
            headers: resHeaders,
            config: cfg,
        }
    }
})

after(async () => {
    if (viteServer) await viteServer.close()
    if (uploadServer) await new Promise((resolve) => uploadServer.close(resolve))
})

describe("multipart/form-data file upload handling", () => {
    it("uploads real File binary part and skips disabled rows", async () => {
        const { setFile, removeFile } = await viteServer.ssrLoadModule("/src/lib/fileStore.ts")
        const { sendApiRequest } = await viteServer.ssrLoadModule("/src/layout/hooks/useSendRequest.ts")

        const sample = new File(["hello-file-bytes"], "hello.txt", { type: "text/plain" })
        setFile("row-1", sample)
        setFile("row-disabled", new File(["skip-me"], "skip.txt", { type: "text/plain" }))

        const beforeCount = capturedCount
        const resp = await sendApiRequest({
            baseUrl: uploadBaseUrl,
            endpoint: "/upload",
            method: "POST",
            headers: [{ id: "ct", key: "Content-Type", value: "multipart/form-data" }],
            requestParams: [],
            contentType: "multipart/form-data",
            formData: [
                { id: "row-1", key: "document", value: "hello.txt", type: "file", src: "hello.txt" },
                { id: "row-text", key: "title", value: "demo", type: "text" },
                { id: "row-disabled", key: "ignored", value: "skip.txt", type: "file", disabled: true },
            ],
        })

        assert.ok(resp)
        assert.equal(resp.statusCode, 200)
        assert.equal(capturedCount, beforeCount + 1)
        assert.match(lastCapturedContentType, /^multipart\/form-data; boundary=/i)
        assert.match(lastCapturedBody, /name="document"; filename="hello\.txt"/)
        assert.match(lastCapturedBody, /hello-file-bytes/)
        assert.match(lastCapturedBody, /name="title"[\s\S]*demo/)
        assert.doesNotMatch(lastCapturedBody, /name="ignored"/)

        removeFile("row-1")
        removeFile("row-disabled")
    })

    it("refuses to send plain-text fallback when a file row has no attached File", async () => {
        const { sendApiRequest } = await viteServer.ssrLoadModule("/src/layout/hooks/useSendRequest.ts")

        const beforeCount = capturedCount
        const resp = await sendApiRequest({
            baseUrl: uploadBaseUrl,
            endpoint: "/upload",
            method: "POST",
            headers: [],
            requestParams: [],
            contentType: "multipart/form-data",
            formData: [
                { id: "missing-id", key: "document", value: "", type: "file", src: "missing.pdf" },
            ],
        })

        assert.equal(resp, null)
        assert.equal(capturedCount, beforeCount)
    })
})
