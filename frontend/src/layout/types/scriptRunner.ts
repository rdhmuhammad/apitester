export interface ExampleResponse {
    id?: string
    name: string
    status?: string
    code?: number
    body?: string
    header?: ItemUrl[] | Array<{key: string; value: string}>
    cookie?: Array<{key: string; value: string}>
}

export interface ItemUrl {
    id?: string;
    key: string;
    value: string;
    description?: string;
    disabled?: boolean;
    type?: string;
    src?: string;
}

export type ColtBodyType = "raw" | "formdata" | "urlencoded" | "file" | "graphql";

export interface RequestBody {
    mode: ColtBodyType;
    raw?: string;
    formdata?: ItemUrl[];
    urlencoded?: ItemUrl[];
    file?: { src?: string } | Record<string, unknown>;
    graphql?: { query?: string; variables?: string } | Record<string, unknown>;
    options?: Record<string, unknown>;
    disabled?: boolean;
}

export interface URLAuth {
    user?: string;
    password?: string;
}

export interface RequestURL {
    raw: string;
    protocol?: string;
    host: string[];
    port?: string;
    path: string[];
    query: ItemUrl[];
    hash?: string;
    auth?: URLAuth;
    variable?: ItemUrl[];
}

export interface ReqAuth {
    id?: string;
    name?: string;
    type: string;
    disabled?: boolean;
    bearer?: ItemUrl[];
    basic?: ItemUrl[];
    apikey?: ItemUrl[];
    oauth2?: ItemUrl[];
    authSource?: "inherit" | "onrequest" | "none" | string;
}

export interface RestRequestResponse {
    id: string
    name: string
    method: string
    url: RequestURL
    headers: ItemUrl[]
    query: ItemUrl[]
    body?: RequestBody
    auth?: ReqAuth
    script: string
    responses?: ExampleResponse[]
    version: string
}
