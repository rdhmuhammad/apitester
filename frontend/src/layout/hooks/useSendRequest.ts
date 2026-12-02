import {useAppDispatch} from "@/app/store/hooks.ts";
import {runPreRequestScript, runScript} from "@/layout/hooks/useScriptRunner.ts";
import type {CollectionVar, ItemUrl} from "@/pages/editor/types/api.ts";
import type React from "react";
import type {ScriptMutationDto, ScriptResultDto} from "@/app/slices/index.ts";
import axios from "@/config/axios.ts";
import type {ScriptLog, SendResponse} from "@/types/response.ts";
import {type AxiosResponse, isCancel} from "axios";
import {resolveFile} from "@/lib/fileStore.ts";
import CustomToast from "@/components/common/toast";
import type { RestRequestResponse } from "../types/scriptRunner";
import {setCurrentResponse, setScriptResult} from "@/app/slices/collectionSlices.ts";
import {resolvePathVariables} from "@/lib/urlUtils.ts";
import {getHttpStatusText} from "@/lib/httpStatus.ts";

export interface ISendRequest {
    baseUrl: string
    endpoint: string
    method: string
    headers: ItemUrl[]
    requestParams: ItemUrl[]
    contentType: string
    raw?: string
    formData?: ItemUrl[]
    signal?: AbortSignal
}

type AxiosResponseWithDuration<T = unknown> = AxiosResponse<T> & {
    duration?: number
}

const buildFormData = async (request: ItemUrl[]): Promise<{ data: FormData; missingFiles: string[] }> => {
    const dt = new FormData()
    const missingFiles: string[] = []
    for (const item of request) {
        if (item.disabled || !item.key) continue
        if (item.type === "file") {
            const file = await resolveFile(item.id ?? "")
            if (file) {
                dt.append(item.key, file)
            } else {
                missingFiles.push(item.key)
            }
            continue
        }
        dt.append(item.key, item.value ?? "")
    }
    return { data: dt, missingFiles }
}

export const buildRawRequest = (request: ISendRequest): string => {
    const isFormData = request.contentType.toLowerCase().includes('multipart/form-data')
    const headersWithoutCt = request.headers.filter(
        h => h.key.toLowerCase() !== 'content-type' && !h.disabled && h.value
    )
    const effectiveContentType = isFormData
        ? 'multipart/form-data; boundary=----WebKitFormBoundary...'
        : request.contentType

    const allHeaders = [
        ...(effectiveContentType ? [{key: 'Content-Type', value: effectiveContentType}] : []),
        ...headersWithoutCt,
    ].filter(h => h.value)

    const headerLines = allHeaders
        .map(h => `${h.key}: ${h.value}`)
        .join('\n')

    const queryString = request.requestParams.length > 0
        ? '?' + request.requestParams.filter(p => !p.disabled && p.key).map(p => `${encodeURIComponent(p.key)}=${encodeURIComponent(p.value ?? '')}`).join('&')
        : ''

    let host = ''
    try {
        host = new URL(request.baseUrl).host
    } catch {
        host = request.baseUrl
    }

    let bodyStr = ''
    if (request.contentType === 'application/json' || request.contentType === 'application/x-www-form-urlencoded') {
        bodyStr = request.raw ?? ''
    } else if (isFormData && request.formData) {
        bodyStr = request.formData
            .filter(f => !f.disabled && f.key)
            .map(f => `${f.key}: ${f.type === 'file' ? (f.src || f.value || '[File]') : f.value}`)
            .join('\n')
    } else if (request.raw) {
        bodyStr = request.raw
    }

    const endpointPath = request.endpoint.split(/[?#]/)[0]
    const lines = [
        `${request.method} ${request.baseUrl}${endpointPath}${queryString} HTTP/1.1`,
        `Host: ${host}`,
        headerLines,
        '',
        bodyStr,
    ]

    return lines.join('\n')
}

const blobToDataUrl = (blob: Blob): Promise<string> =>
    new Promise((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(reader.result as string)
        reader.onerror = reject
        reader.readAsDataURL(blob)
    })

export const parseBlobResponse = async (blob: Blob, contentType: string): Promise<{
    data: unknown
    rawText?: string
    size: string
    byteSize: number
    isBinary: boolean
}> => {
    const ct = (contentType ?? "").toLowerCase()
    const isJson = ct.includes("application/json") || ct.includes("text/")
    const isBinary = !!ct && !isJson

    if (isBinary) {
        const dataUrl = await blobToDataUrl(blob)
        return {data: dataUrl, size: (blob.size / 1024).toFixed(2), byteSize: blob.size, isBinary}
    }

    const text = await blob.text()
    const byteSize = new Blob([text]).size
    try {
        return {data: JSON.parse(text), rawText: text, size: (byteSize / 1024).toFixed(2), byteSize, isBinary}
    } catch {
        return {data: text, rawText: text, size: (byteSize / 1024).toFixed(2), byteSize, isBinary}
    }
}

export const sendApiRequest = async (request: ISendRequest): Promise<SendResponse | null> => {
    const isFormData = request.contentType.toLowerCase().includes("multipart/form-data")
    const baseURL = request.baseUrl
    // Strip any query/hash on endpoint because requestParams carries query parameters separately.
    const url = request.endpoint.split(/[?#]/)[0]

    const requestHeaders: Record<string, string> = {}
    for (const it of request.headers) {
        if (it.disabled) continue
        // When sending FormData, omit Content-Type header so Axios/browser automatically computes boundary
        if (isFormData && it.key.toLowerCase() === "content-type") {
            continue
        }
        requestHeaders[it.key] = it.value ?? ""
    }
    if (!isFormData && request.contentType) {
        requestHeaders["Content-Type"] = request.contentType
    }

    let requestData: unknown = undefined
    if (isFormData) {
        const { data, missingFiles } = await buildFormData(request.formData ?? [])
        if (missingFiles.length > 0) {
            CustomToast.error(
                `File not attached for multipart field(s): ${missingFiles.join(", ")}. Please select the file again.`
            )
            return null
        }
        requestData = data
    } else if (request.contentType === "application/json") {
        requestData = request.raw ?? "{}"
    } else if (request.raw) {
        requestData = request.raw
    }

    try {
        const response = await axios.request({
            method: request.method,
            headers: requestHeaders,
            baseURL,
            url,
            params: request.requestParams.reduce((acc, it) => {
                if (!it.disabled) {
                    acc[it.key] = it.value ?? ""
                }
                return acc
            }, {} as Record<string, string>),
            data: requestData,
            responseType: "blob",
            validateStatus: () => true, // Do not throw on non-2xx status codes
            signal: request.signal,
        }) as AxiosResponseWithDuration<Blob>

        const contentType = (response.headers["content-type"] as string)?.toLowerCase() ?? ""
        const {data, rawText, size: responseSize, byteSize, isBinary} = await parseBlobResponse(response.data as Blob, contentType)

        const responseHeaders: Record<string, string> = {}
        if (response.headers) {
            Object.entries(response.headers as Record<string, unknown>).forEach(([k, v]) => {
                if (typeof v === 'string') responseHeaders[k] = v
            })
        }

        return {
            rawRequest: buildRawRequest(request),
            protocol: "HTTP/1.1",
            responseTime: response.duration ?? 0,
            responseSize,
            responseSizeBytes: byteSize,
            statusCode: response?.status ?? 0,
            statusText: response?.statusText || (response?.status ? getHttpStatusText(response.status, 'UNKNOWN') : 'UNKNOWN'),
            data,
            rawText,
            contentType,
            isBinary,
            headers: responseHeaders,
        }
    } catch (err: unknown) {
        if (isCancel(err)) {
            CustomToast.error("Request canceled");
            return {
                rawRequest: buildRawRequest(request),
                protocol: "HTTP/1.1",
                responseTime: 0,
                responseSize: "0",
                responseSizeBytes: 0,
                statusCode: 0,
                statusText: "Canceled",
                data: null,
                rawText: "",
                contentType: "",
                isBinary: false,
                headers: {},
            }
        }

        const error = err as {
            message?: string
            duration?: number
            response?: {
                data?: Blob
                headers?: Record<string, string | undefined>
                status?: number
                statusText?: string
            }
        };
        // Handle network errors (e.g. ERR_CONNECTION_REFUSED, CORS)
        const blob = error?.response?.data
        const contentType = error?.response?.headers?.["content-type"] ?? ""
        const {data, rawText, size, byteSize, isBinary} = blob
            ? await parseBlobResponse(blob, contentType)
            : {data: null, rawText: "", size: "0", byteSize: 0, isBinary: false}

        CustomToast.error(error.message ?? "Request failed");
        return {
            rawRequest: buildRawRequest(request),
            protocol: "HTTP/1.1",
            responseTime: error.duration ?? 0,
            responseSize: size,
            responseSizeBytes: byteSize,
            statusCode: error.response?.status ?? 0,
            statusText: error.response?.statusText || (error.response?.status ? getHttpStatusText(error.response.status, error.message ?? "UNKNOWN") : (error.message ?? "UNKNOWN")),
            data,
            rawText,
            contentType,
            isBinary,
            headers: {},
        }
    }
}

const resolveVariables = (value: unknown, vars: Record<string, unknown>): string => {
    if (value === null || value === undefined) return ""
    let str: string
    if (typeof value === "string") {
        str = value
    } else if (typeof value === "object") {
        if (value && typeof (value as any).toString === "function" && (value as any).toString !== Object.prototype.toString) {
            str = (value as any).toString()
        } else {
            str = JSON.stringify(value)
        }
    } else {
        str = String(value)
    }

    return str.replace(/\{\{([^{}]+)\}\}/g, (_, key: string) => {
        const k = key.trim()
        const resolved = vars[k]
        if (resolved === undefined || resolved === null) return `{{${key}}}`
        if (typeof resolved === "object") {
            if (resolved && typeof (resolved as any).toString === "function" && (resolved as any).toString !== Object.prototype.toString) {
                return (resolved as any).toString()
            }
            return JSON.stringify(resolved)
        }
        return String(resolved)
    })
}

const formatVariableValue = (val: unknown): string | null => {
    if (val === null || val === undefined) return null
    if (typeof val === "string") return val
    if (typeof val === "object") {
        if (val && typeof (val as any).toString === "function" && (val as any).toString !== Object.prototype.toString) {
            return (val as any).toString()
        }
        return JSON.stringify(val)
    }
    return String(val)
}

const applyVariableMutations = (
    mutations: Record<string, unknown>,
    varsObj: Record<string, string>,
    runtimeVariables: CollectionVar[],
    setRuntimeVariables: React.Dispatch<React.SetStateAction<CollectionVar[]>>
) => {
    for (const [key, rawValue] of Object.entries(mutations)) {
        const value = formatVariableValue(rawValue)
        if (value === null) {
            delete varsObj[key]
        } else {
            varsObj[key] = value
        }
        const existingIndex = runtimeVariables.findIndex((v) => v.key === key)
        if (value === null) {
            if (existingIndex >= 0) {
                const removedId = runtimeVariables[existingIndex].id
                runtimeVariables.splice(existingIndex, 1)
                setRuntimeVariables((current) => current.filter((item) => item.id !== removedId))
            }
        } else if (existingIndex >= 0) {
            runtimeVariables[existingIndex] = {...runtimeVariables[existingIndex], value}
            const updatedItem = runtimeVariables[existingIndex]
            setRuntimeVariables((current) =>
                current.map((item) => (item.id === updatedItem.id ? {...item, value} : item))
            )
        } else {
            const newVar: CollectionVar = {
                id: crypto.randomUUID(),
                key,
                value,
                type: "string",
                category: "",
            }
            runtimeVariables.push(newVar)
            setRuntimeVariables((current) => [
                ...current,
                newVar,
            ])
        }
    }
}

export const applyMutatedRequestToSendConfig = (
    baseConfig: ISendRequest,
    mutatedRequest: RestRequestResponse,
    vars: Record<string, string>,
    initialUrl?: string
): ISendRequest => {
    const method = String(mutatedRequest.method || baseConfig.method).toUpperCase()

    // 1. Headers normalization
    const rawHeaders: ItemUrl[] = []
    if (Array.isArray(mutatedRequest.headers)) {
        for (const item of mutatedRequest.headers) {
            if (!item) continue
            if (typeof item === "object") {
                const rec = item as unknown as Record<string, unknown>
                const k = rec.key ?? rec.name ?? ""
                const v = rec.value !== undefined ? rec.value : ""
                rawHeaders.push({
                    id: typeof rec.id === "string" && rec.id ? rec.id : crypto.randomUUID(),
                    key: resolveVariables(String(k), vars),
                    value: resolveVariables(v, vars),
                    disabled: Boolean(rec.disabled),
                })
            }
        }
        // Also check if non-numeric properties were set on the array itself: e.g. headers["X-Signature"] = "..."
        for (const [propKey, propVal] of Object.entries(mutatedRequest.headers)) {
            if (/^\d+$/.test(propKey) || typeof propVal === "function") continue
            rawHeaders.push({
                id: crypto.randomUUID(),
                key: resolveVariables(propKey, vars),
                value: resolveVariables(propVal, vars),
                disabled: false,
            })
        }
    } else if (mutatedRequest.headers && typeof mutatedRequest.headers === "object") {
        for (const [key, value] of Object.entries(mutatedRequest.headers)) {
            if (typeof value === "function") continue
            rawHeaders.push({
                id: crypto.randomUUID(),
                key: resolveVariables(key, vars),
                value: resolveVariables(value, vars),
                disabled: false,
            })
        }
    }

    // 1b. Auth normalization (apply mutatedRequest.auth if active and not disabled)
    const auth = mutatedRequest.auth
    const extraAuthQueryParams: ItemUrl[] = []
    if (auth && !auth.disabled && auth.authSource !== "none" && auth.type && auth.type !== "noauth") {
        const authType = auth.type.toLowerCase()
        const upsertAuthHeader = (hdrKey: string, hdrVal: string) => {
            const existingIdx = rawHeaders.findIndex(
                (h) => !h.disabled && h.key.toLowerCase() === hdrKey.toLowerCase()
            )
            if (existingIdx !== -1) {
                rawHeaders[existingIdx].value = hdrVal
            } else {
                rawHeaders.push({ id: crypto.randomUUID(), key: hdrKey, value: hdrVal, disabled: false })
            }
        }
        if (authType === "bearer" && Array.isArray(auth.bearer)) {
            const tokenEntry = auth.bearer.find((p) => p.key === "token") ?? auth.bearer[0]
            const tokenVal = tokenEntry ? resolveVariables(tokenEntry.value ?? "", vars) : ""
            if (tokenVal) {
                upsertAuthHeader("Authorization", /^bearer\s+/i.test(tokenVal) ? tokenVal : `Bearer ${tokenVal}`)
            }
        } else if (authType === "basic" && Array.isArray(auth.basic)) {
            const user = resolveVariables(auth.basic.find((p) => p.key === "username")?.value ?? "", vars)
            const pass = resolveVariables(auth.basic.find((p) => p.key === "password")?.value ?? "", vars)
            if (user || pass) {
                upsertAuthHeader("Authorization", `Basic ${btoa(`${user}:${pass}`)}`)
            }
        } else if (authType === "apikey" && Array.isArray(auth.apikey)) {
            const k = resolveVariables(auth.apikey.find((p) => p.key === "key")?.value ?? "", vars)
            const v = resolveVariables(auth.apikey.find((p) => p.key === "value")?.value ?? "", vars)
            const where = resolveVariables(auth.apikey.find((p) => p.key === "in")?.value ?? "header", vars)
            if (k) {
                if (where.toLowerCase() === "query") {
                    extraAuthQueryParams.push({ id: crypto.randomUUID(), key: k, value: v, disabled: false })
                } else {
                    upsertAuthHeader(k, v)
                }
            }
        }
    }

    const contentTypeHeader = rawHeaders.find(
        (h) => h?.key?.toLowerCase() === "content-type" && !h.disabled
    )
    let contentType = contentTypeHeader
        ? contentTypeHeader.value
        : baseConfig.contentType

    const headers: ItemUrl[] = rawHeaders.filter(
        (h) => !h.disabled && h?.key?.toLowerCase() !== "content-type"
    )

    // 2. Query params normalization
    const urlQuerySource = mutatedRequest.url && typeof mutatedRequest.url === "object"
        ? (mutatedRequest.url as unknown as Record<string, unknown>).query
        : undefined
    const rawParamsSource = (Array.isArray(urlQuerySource) && urlQuerySource.length > 0 ? urlQuerySource : mutatedRequest.query) ?? urlQuerySource ?? baseConfig.requestParams
    const requestParams: ItemUrl[] = []

    if (Array.isArray(rawParamsSource)) {
        for (const q of rawParamsSource) {
            if (!q || typeof q !== "object") continue
            const rec = q as unknown as Record<string, unknown>
            if (rec.disabled) continue
            requestParams.push({
                ...(q as ItemUrl),
                key: resolveVariables(rec.key, vars),
                value: resolveVariables(rec.value, vars),
            })
        }
    } else if (rawParamsSource && typeof rawParamsSource === "object") {
        for (const [key, value] of Object.entries(rawParamsSource)) {
            if (typeof value === "function") continue
            requestParams.push({
                id: crypto.randomUUID(),
                key: resolveVariables(key, vars),
                value: resolveVariables(value, vars),
                disabled: false,
            })
        }
    }
    requestParams.push(...extraAuthQueryParams)

    // 3. URL & Endpoint normalization
    let baseUrl = resolveVariables(baseConfig.baseUrl, vars)
    const rawPathVars = mutatedRequest.url && typeof mutatedRequest.url === "object" && Array.isArray(mutatedRequest.url.variable)
        ? mutatedRequest.url.variable.filter((v) => !v.disabled)
        : []
    const resolveVarStr = (val: string) => resolveVariables(val, vars)
    let endpoint = resolvePathVariables(resolveVariables(baseConfig.endpoint, vars), rawPathVars, resolveVarStr)

    let rawUrlString: unknown = undefined
    if (typeof mutatedRequest.url === "string") {
        rawUrlString = mutatedRequest.url
    } else if (mutatedRequest.url && typeof mutatedRequest.url === "object") {
        const urlObj = mutatedRequest.url as unknown as Record<string, unknown>
        if ("raw" in urlObj && urlObj.raw !== undefined) {
            rawUrlString = urlObj.raw
        } else if ("href" in urlObj && urlObj.href !== undefined) {
            rawUrlString = urlObj.href
        }
    }

    if (rawUrlString !== undefined && rawUrlString !== "" && rawUrlString !== initialUrl) {
        const rawUrl = resolveVariables(rawUrlString, vars)
        if (/^https?:\/\//i.test(rawUrl)) {
            try {
                const parsed = new URL(rawUrl)
                baseUrl = parsed.origin
                const resolvedPathname = resolvePathVariables(parsed.pathname, rawPathVars, resolveVarStr)
                endpoint = `${resolvedPathname}${parsed.search ? parsed.search : ""}${parsed.hash}`
            } catch {
                endpoint = resolvePathVariables(rawUrl.split(/[?#]/)[0], rawPathVars, resolveVarStr)
            }
        } else {
            endpoint = resolvePathVariables(rawUrl.split(/[?#]/)[0], rawPathVars, resolveVarStr)
        }
    }

    // 4. Body normalization
    let raw = baseConfig.raw !== undefined ? resolveVariables(baseConfig.raw, vars) : undefined
    let formDataBody = baseConfig.formData

    if (typeof mutatedRequest.body === "string") {
        raw = resolveVariables(mutatedRequest.body, vars)
    } else if (mutatedRequest.body && typeof mutatedRequest.body === "object") {
        const bodyObj = mutatedRequest.body as unknown as Record<string, unknown>
        if (bodyObj.disabled) {
            raw = undefined
            formDataBody = undefined
        } else if (bodyObj.mode === "urlencoded" && Array.isArray(bodyObj.urlencoded)) {
            const params = new URLSearchParams()
            for (const item of bodyObj.urlencoded) {
                if (item && typeof item === "object") {
                    const entry = item as Record<string, unknown>
                    if (!entry.disabled && entry.key) {
                        params.append(
                            resolveVariables(entry.key, vars),
                            resolveVariables(entry.value ?? "", vars)
                        )
                    }
                }
            }
            raw = params.toString()
            if (!contentType) contentType = "application/x-www-form-urlencoded"
        } else if (bodyObj.mode === "graphql" && bodyObj.graphql && typeof bodyObj.graphql === "object") {
            const gql = bodyObj.graphql as Record<string, unknown>
            const q = resolveVariables(gql.query ?? "", vars)
            let v: unknown = gql.variables
            if (typeof v === "string") {
                const resolvedV = resolveVariables(v, vars)
                try { v = JSON.parse(resolvedV) } catch { v = resolvedV }
            }
            raw = JSON.stringify({ query: q, variables: v })
            if (!contentType) contentType = "application/json"
        } else if ("raw" in bodyObj && bodyObj.raw !== undefined) {
            raw = resolveVariables(bodyObj.raw, vars)
        } else if (!("mode" in bodyObj) && !("formdata" in bodyObj)) {
            // User set request.body = { ... } directly
            raw = resolveVariables(bodyObj, vars)
        }

        if (!bodyObj.disabled && "formdata" in bodyObj && Array.isArray(bodyObj.formdata)) {
            formDataBody = bodyObj.formdata.map((item) => {
                const entry = item as ItemUrl
                return {
                    ...entry,
                    key: resolveVariables(entry.key ?? "", vars),
                    value: resolveVariables(entry.value ?? "", vars),
                }
            })
        }
    }

    return {
        baseUrl,
        endpoint,
        method,
        headers,
        requestParams,
        contentType,
        raw,
        formData: formDataBody,
        signal: baseConfig.signal,
    }
}

export const useSendRequest = () => {
    const dispatch = useAppDispatch();

    return async (
        config: ISendRequest,
        context: {
            requestId: string;
            request?: RestRequestResponse;
            preScriptValue?: string;
            scriptValue?: string;
            runtimeVariables: CollectionVar[];
            setRuntimeVariables: React.Dispatch<React.SetStateAction<CollectionVar[]>>;
        }
    ) => {
        const varsObj: Record<string, string> = {}
        context.runtimeVariables.forEach(v => {
            varsObj[v.key] = v.value
        })
        if (config.baseUrl) {
            varsObj["BASE_URL"] = config.baseUrl
            context.runtimeVariables
                .filter(v => v.category === "BASE_URL")
                .forEach(v => {
                    varsObj[v.key] = config.baseUrl
                })
        }

        let finalConfig = config
        let executedRequest: RestRequestResponse | undefined = context.request
        const collectedResults: ScriptResultDto[] = []
        const collectedLogs: ScriptLog[] = []
        const collectedMutations: ScriptMutationDto[] = []
        const mergedMutations: Record<string, string | null> = {}

        // 1. Pre-request script phase (mutates request payload before sending)
        if (context.preScriptValue?.trim() && context.request) {
            try {
                const cleanBase = (config.baseUrl ?? "").replace(/\/+$/, "")
                const cleanEndpoint = (config.endpoint ?? "").replace(/^\/+/, "")
                const initialFullUrl = cleanBase
                    ? (cleanEndpoint ? `${cleanBase}/${cleanEndpoint}` : cleanBase)
                    : cleanEndpoint

                const initialRequest: RestRequestResponse = {
                    ...context.request,
                    method: config.method,
                    url: {
                        ...(typeof context.request.url === "object" ? context.request.url : { host: [], path: [], query: [] }),
                        raw: initialFullUrl,
                    },
                }

                const preOutput = await runPreRequestScript({
                    script: context.preScriptValue,
                    request: initialRequest,
                    variables: varsObj,
                })

                if (preOutput.mutations) {
                    Object.assign(mergedMutations, preOutput.mutations)
                    if (Object.keys(preOutput.mutations).length > 0) {
                        collectedMutations.push({
                            type: "prerequest",
                            mutations: preOutput.mutations,
                        })
                    }
                    applyVariableMutations(
                        preOutput.mutations,
                        varsObj,
                        context.runtimeVariables,
                        context.setRuntimeVariables
                    )
                    if (preOutput.mutations["BASE_URL"]) {
                        config.baseUrl = String(preOutput.mutations["BASE_URL"])
                    }
                    context.runtimeVariables
                        .filter(v => v.category === "BASE_URL")
                        .forEach(v => {
                            if (preOutput.mutations[v.key]) {
                                config.baseUrl = String(preOutput.mutations[v.key])
                            }
                        })
                }

                if (preOutput.logs?.length) {
                    collectedLogs.push(...preOutput.logs)
                }

                if (preOutput.result !== undefined) {
                    collectedResults.push({
                        type: "prerequest",
                        data: preOutput.result,
                    })
                }

                executedRequest = preOutput.request
                finalConfig = applyMutatedRequestToSendConfig(config, preOutput.request, varsObj, initialFullUrl)

                if (preOutput.skipRequest) {
                    collectedLogs.push({
                        type: "info",
                        message: "Request execution skipped by pm.execution.skipRequest()",
                        timestamp: Date.now(),
                        scriptType: "prerequest",
                    })
                    dispatch(setScriptResult({
                        id: context.requestId,
                        result: collectedResults,
                        mutations: collectedMutations,
                        logs: collectedLogs,
                    }))
                    return
                }
            } catch (err: unknown) {
                const msg = err instanceof Error ? err.message : String(err)
                CustomToast.error(`Pre-request script error: ${msg}`)
                collectedLogs.push({
                    type: "error",
                    message: `Pre-request script error: ${msg}`,
                    timestamp: Date.now(),
                    scriptType: "prerequest",
                })
                dispatch(setScriptResult({
                    id: context.requestId,
                    result: collectedResults,
                    mutations: collectedMutations,
                    logs: collectedLogs,
                }))
                return;
            }
        }

        // 2. Send API request
        const response = await sendApiRequest(finalConfig);
        if (!response) return;
        dispatch(setCurrentResponse({id: context.requestId, response}));

        // 3. Post-request script phase
        if (context.scriptValue?.trim()) {
            try {
                const {result, mutations, logs} = await runScript({
                    script: context.scriptValue,
                    response,
                    request: executedRequest,
                    variables: varsObj,
                })

                if (mutations) {
                    Object.assign(mergedMutations, mutations)
                    if (Object.keys(mutations).length > 0) {
                        collectedMutations.push({
                            type: "postrequest",
                            mutations,
                        })
                    }
                    applyVariableMutations(
                        mutations,
                        varsObj,
                        context.runtimeVariables,
                        context.setRuntimeVariables
                    )
                }

                if (logs?.length) {
                    collectedLogs.push(...logs)
                }

                if (result !== undefined) {
                    collectedResults.push({
                        type: "postrequest",
                        data: result,
                    })
                }
            } catch (err: unknown) {
                const msg = err instanceof Error ? err.message : String(err)
                CustomToast.error(`Post-request script error: ${msg}`)
                collectedLogs.push({
                    type: "error",
                    message: `Post-request script error: ${msg}`,
                    timestamp: Date.now(),
                    scriptType: "postrequest",
                })
            }
        }

        // 4. Save combined script results to Redux
        if (collectedResults.length > 0 || collectedLogs.length > 0 || collectedMutations.length > 0 || Object.keys(mergedMutations).length > 0) {
            dispatch(setScriptResult({
                id: context.requestId,
                result: collectedResults,
                mutations: collectedMutations,
                logs: collectedLogs,
            }))
        }

        return response
    }
}

export const useRequestSender = useSendRequest;

