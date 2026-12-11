const properties = [
	"color", "background-color", "border-color", "font-family", "font-size",
	"font-style", "font-weight", "text-align", "text-decoration-line",
	"text-decoration-color", "vertical-align", "line-height",
];

export function keepMessageAppearance(element: Element) {
	const original = element.getAttribute("style");
	const source = document.createElement("span").style;
	const safe = document.createElement("span").style;
	if (original) source.cssText = original;
	for (const name of properties) {
		const value = source.getPropertyValue(name);
		if (!value || /url\s*\(|var\s*\(|image\s*\(|expression\s*\(|\\/i.test(value)) continue;
		safe.setProperty(name, value);
	}
	if (safe.length) element.setAttribute("style", safe.cssText);
	else element.removeAttribute("style");
	return /(?:^|;)\s*(?:color|background-color):/.test(safe.cssText)
		|| element.hasAttribute("color") || element.hasAttribute("bgcolor") || element.hasAttribute("text");
}
