// The basic entities, accepted in any case (&AMP; is valid HTML).
const BASIC: Record<string, string> = {
	amp: "&",
	lt: "<",
	gt: ">",
	quot: '"',
	apos: "'",
	nbsp: " ",
};

// Common typographic and symbol entities, matched exactly (entity names are
// case-sensitive). Anything not listed stays as literal text, which is safe.
const NAMED: Record<string, string> = {
	lsquo: "‘",
	rsquo: "’",
	sbquo: "‚",
	ldquo: "“",
	rdquo: "”",
	bdquo: "„",
	laquo: "«",
	raquo: "»",
	lsaquo: "‹",
	rsaquo: "›",
	ndash: "–",
	mdash: "—",
	hellip: "…",
	bull: "•",
	middot: "·",
	prime: "′",
	Prime: "″",
	copy: "©",
	reg: "®",
	trade: "™",
	deg: "°",
	times: "×",
	divide: "÷",
	plusmn: "±",
	frac12: "½",
	frac14: "¼",
	frac34: "¾",
	euro: "€",
	pound: "£",
	yen: "¥",
	cent: "¢",
	sect: "§",
	para: "¶",
	dagger: "†",
	Dagger: "‡",
	larr: "←",
	rarr: "→",
	uarr: "↑",
	darr: "↓",
	harr: "↔",
	ensp: " ",
	emsp: " ",
	thinsp: " ",
	shy: "",
	zwnj: "",
	zwj: "",
};

function decodeEntities(s: string): string {
	// One pass, so "&amp;lt;" becomes "&lt;" and not "<".
	return s.replace(
		/&(#x[0-9a-f]{1,6}|#[0-9]{1,7}|[a-z][a-z0-9]{1,7});/gi,
		(m, e) => {
			const ref = e as string;
			if (ref.startsWith("#")) {
				const hex = ref[1] === "x" || ref[1] === "X";
				const code = hex
					? Number.parseInt(ref.slice(2), 16)
					: Number(ref.slice(1));
				return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
			}
			return NAMED[ref] ?? BASIC[ref.toLowerCase()] ?? m;
		},
	);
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
