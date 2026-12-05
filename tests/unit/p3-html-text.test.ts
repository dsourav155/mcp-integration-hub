import { describe, expect, it } from "vitest";
import { htmlToText } from "../../src/core/text.js";

describe("p3 HTML to plain text", () => {
	it("drops tags and keeps the words", () => {
		expect(htmlToText("<p>Agenda: <b>roadmap</b> review</p>")).toBe(
			"Agenda: roadmap review",
		);
	});

	it("turns block ends and line breaks into newlines", () => {
		expect(
			htmlToText("<p>one</p><p>two<br>three</p><ul><li>a</li><li>b</li></ul>"),
		).toBe("one\ntwo\nthree\na\nb");
	});

	it("removes script and style contents entirely", () => {
		expect(
			htmlToText(
				'hi<script>alert("x")</script><style>p{color:red}</style> there',
			),
		).toBe("hi there");
	});

	it("decodes entities once, leaving decoded markup as plain text", () => {
		expect(
			htmlToText(
				"a &amp; b &lt;i&gt; &quot;q&quot; &#39;s&#39; &#x41;&#66;&nbsp;c",
			),
		).toBe("a & b <i> \"q\" 's' AB c");
		expect(htmlToText("&amp;lt;")).toBe("&lt;");
	});

	it("collapses whitespace and leaves plain text alone", () => {
		expect(htmlToText("  plain\t\ttext \n\n\n\n next  ")).toBe(
			"plain text\n\nnext",
		);
	});

	it("caps the result", () => {
		expect(htmlToText("x".repeat(100), 10)).toBe("x".repeat(10));
	});

	it("drops unterminated tags and comments", () => {
		expect(htmlToText("a<!-- secret -->b <img src=x onerror=alert(1)")).toBe(
			"ab",
		);
	});
});
