import type { ESTree } from "@oxlint/plugins";

/** The name of the property that `node` reads, such as `commit` for `harness.commit`, when the source names it. */
export function propertyName(node: ESTree.MemberExpression): string | undefined {
	if (!node.computed) return node.property.type === "Identifier" ? node.property.name : undefined;

	return node.property.type === "Literal" && node.property.value !== null ? String(node.property.value) : undefined;
}

/** Whether `inner` is in the source range of `outer`. */
export function within(inner: ESTree.Span, outer: ESTree.Span): boolean {
	return inner.start >= outer.start && inner.end <= outer.end;
}

/** The ancestors of `node`, from its parent up to the program. */
export function ancestors(node: ESTree.Node): ESTree.Node[] {
	const found: ESTree.Node[] = [];

	for (let current = node.parent; current !== null; current = current.parent) found.push(current);

	return found;
}
