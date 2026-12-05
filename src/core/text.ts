const ENTITIES: Record<string, string> = {
	amp: "&",
	lt: "<",
	gt: ">",
	quot: '"',
	apos: "'",
	nbsp: " ",
};

function decodeEntities(s: string): string {
	// One pass, so "&amp;lt;" becomes "&lt;" and not "<".
	return s.replace(/&(#x[0-9a-f]{1,6}|#[0-9]{1,7}|[a-z]{2,6});/gi, (m, e) => {
		const ref = (e as string).toLowerCase();
		if (ref.startsWith("#")) {
			const code = ref.startsWith("#x")
				? Number.parseInt(ref.slice(2), 16)
				: Number(ref.slice(1));
			return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
		}
		return ENTITIES[ref] ?? m;
	});
}

// A small allow-nothing sanitiser: every tag goes, script and style contents
// go with it, block ends become newlines, entities are decoded once. The
// result is plain text and is never treated as HTML again.
export function htmlToText(
	html: string,
	maxChars = Number.POSITIVE_INFINITY,
): string {
	const text = html
		.replace(/<!--[\s\S]*?(?:-->|$)/g, "")
		.replace(/<(script|style)\b[\s\S]*?(?:<\/\1\s*>|$)/gi, "")
		.replace(/<br\s*\/?>|<\/(?:p|div|li|h[1-6]|tr|blockquote)\s*>/gi, "\n")
		.replace(/<[^>]*(?:>|$)/g, "");
	return decodeEntities(text)
		.replace(/[ \t\f\v ]+/g, " ")
		.replace(/ *\n */g, "\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim()
		.slice(0, maxChars);
}
