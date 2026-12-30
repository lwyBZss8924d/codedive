// ATIF permits repeated members. Provider evidence must retain their counters
// for audit and reject the payload before JSON.parse can select a winner.
export function parseJson(bytes: Uint8Array | string, onDuplicate?: (usages: Record<string, number>[]) => never) {
    const text = typeof bytes === "string" ? bytes : new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    if (text.charCodeAt(0) === 0xfeff || !text.isWellFormed()) throw new Error("invalid JSON encoding");
    const tokens = /["{}[\]]|-?(\d+)(?:\.\d+)?(?:[eE][+-]?\d+)?/g;
    const colon = /[ \t\r\n]*:/y;
    const scopes: { keys: Set<string>, usage?: Record<string, number> }[] = [];
    const usages: Record<string, number>[] = [];
    let duplicate = false, depth = 0, token;
    let key: string | undefined;
    while ((token = tokens.exec(text))) {
        if (token[0] === '"') {
            let end = tokens.lastIndex;
            while (end < text.length && text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
            const value = JSON.parse(text.slice(token.index, end + 1));
            if (!value.isWellFormed()) throw new Error("invalid JSON Unicode");
            tokens.lastIndex = colon.lastIndex = end + 1;
            if (onDuplicate && colon.test(text)) {
                const { keys } = scopes[depth - 1]!;
                if (keys.has(value)) duplicate = true;
                keys.add(value);
                key = value;
                continue;
            }
        } else if (token[0] === "{" || token[0] === "[") {
            if (++depth > 128) throw new Error("JSON nesting limit exceeded");
            if (onDuplicate) {
                const usage = key === "usage" && token[0] === "{" ? Object.create(null) : undefined;
                if (usage) usages.push(usage);
                scopes.push({ keys: new Set(), usage });
            }
        } else if (token[1]) {
            if (token[1].length > 4_300) throw new Error("JSON number out of range");
            const usage = scopes[depth - 1]?.usage;
            const count = Number(token[0]);
            if (usage && key !== undefined && Number.isSafeInteger(count) && count >= 0) {
                usage[key] = Math.max(usage[key] ?? 0, count);
            }
        } else {
            depth--;
            if (onDuplicate) scopes.pop();
        }
        key = undefined;
    }
    if (duplicate && onDuplicate) onDuplicate(usages);
    return JSON.parse(text);
}
