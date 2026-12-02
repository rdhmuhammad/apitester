const files = new Map<string, File>()

const DB_NAME = "apitester-files"
const STORE_NAME = "files"

function openDb(): Promise<IDBDatabase | null> {
    if (typeof indexedDB === "undefined") return Promise.resolve(null)
    return new Promise((resolve) => {
        try {
            const req = indexedDB.open(DB_NAME, 1)
            req.onupgradeneeded = () => {
                const db = req.result
                if (!db.objectStoreNames.contains(STORE_NAME)) {
                    db.createObjectStore(STORE_NAME)
                }
            }
            req.onsuccess = () => resolve(req.result)
            req.onerror = () => resolve(null)
        } catch {
            resolve(null)
        }
    })
}

async function putInIdb(id: string, file: File): Promise<void> {
    const db = await openDb()
    if (!db) return
    await new Promise<void>((resolve) => {
        try {
            const tx = db.transaction(STORE_NAME, "readwrite")
            tx.objectStore(STORE_NAME).put(file, id)
            tx.oncomplete = () => {
                db.close()
                resolve()
            }
            tx.onerror = () => {
                db.close()
                resolve()
            }
        } catch {
            db.close()
            resolve()
        }
    })
}

async function getFromIdb(id: string): Promise<File | undefined> {
    const db = await openDb()
    if (!db) return undefined
    return new Promise<File | undefined>((resolve) => {
        try {
            const tx = db.transaction(STORE_NAME, "readonly")
            const req = tx.objectStore(STORE_NAME).get(id)
            req.onsuccess = () => {
                const val = req.result
                resolve(val instanceof File ? val : undefined)
            }
            req.onerror = () => resolve(undefined)
            tx.oncomplete = () => db.close()
            tx.onerror = () => db.close()
        } catch {
            db.close()
            resolve(undefined)
        }
    })
}

async function deleteFromIdb(id: string): Promise<void> {
    const db = await openDb()
    if (!db) return
    await new Promise<void>((resolve) => {
        try {
            const tx = db.transaction(STORE_NAME, "readwrite")
            tx.objectStore(STORE_NAME).delete(id)
            tx.oncomplete = () => {
                db.close()
                resolve()
            }
            tx.onerror = () => {
                db.close()
                resolve()
            }
        } catch {
            db.close()
            resolve()
        }
    })
}

export const setFile = (id: string, file: File) => {
    files.set(id, file)
    void putInIdb(id, file)
}

export const getFile = (id: string): File | undefined => {
    return files.get(id)
}

export const resolveFile = async (id: string): Promise<File | undefined> => {
    if (!id) return undefined
    const cached = files.get(id)
    if (cached) return cached

    const persisted = await getFromIdb(id)
    if (persisted) {
        files.set(id, persisted)
        return persisted
    }
    return undefined
}

export const removeFile = (id: string) => {
    files.delete(id)
    void deleteFromIdb(id)
}
