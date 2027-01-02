import { finding } from "./rules.mjs";

function adjacency(edges) {
  const graph = new Map();
  for (const edge of edges) {
    if (!graph.has(edge.source)) graph.set(edge.source, []);
    graph.get(edge.source).push(edge);
  }
  return graph;
}

// Tarjan 只负责分组。成员排序用于稳定比较，不能当作实际路径打印。
function components(graph) {
  const index = new Map();
  const low = new Map();
  const stack = [];
  const active = new Set();
  const groups = [];
  function visit(node) {
    index.set(node, index.size);
    low.set(node, index.get(node));
    active.add(node);
    stack.push(node);
    for (const { target } of graph.get(node) ?? []) {
      if (!index.has(target)) {
        visit(target);
        low.set(node, Math.min(low.get(node), low.get(target)));
      } else if (active.has(target)) {
        low.set(node, Math.min(low.get(node), index.get(target)));
      }
    }
    if (low.get(node) !== index.get(node)) return;
    const group = [];
    do {
      const member = stack.pop();
      group.push(member);
      active.delete(member);
    } while (group.at(-1) !== node);
    if (group.length > 1 || graph.get(node)?.some((edge) => edge.target === node))
      groups.push(group.sort());
  }
  for (const node of graph.keys()) if (!index.has(node)) visit(node);
  return groups;
}

// 从指定的首边出发，沿真实导入边 BFS 找到回到起点的最短路径。
function closePath(first, graph, members) {
  const queue = [first.target];
  const previous = new Map([[first.target, first]]);
  for (const node of queue) {
    if (node === first.source) {
      const chain = [];
      let cursor = node;
      do {
        const edge = previous.get(cursor);
        chain.push(edge);
        cursor = edge.source;
      } while (cursor !== first.source);
      return chain.reverse();
    }
    for (const edge of graph.get(node)) {
      if (!members.has(edge.target) || previous.has(edge.target)) continue;
      previous.set(edge.target, edge);
      queue.push(edge.target);
    }
  }
  throw new Error("强连通分量中未找到闭合路径");
}

export function analyzeCycles(edges) {
  const runtime = adjacency(edges.filter((edge) => edge.kind !== "type"));
  const full = adjacency(edges);
  const runtimeGroups = components(runtime);
  const allGroups = components(full);
  const runtimeCycles = runtimeGroups.map((group) => {
    const members = new Set(group);
    const first = runtime.get(group[0]).find((edge) => members.has(edge.target));
    return finding("CYCLE_RUNTIME", closePath(first, runtime, members), group);
  });
  const typeCycles = [];
  for (const group of allGroups) {
    const members = new Set(group);
    // 同一大分量可能含已有运行时环。只用没有同向运行时边的纯类型边作证据。
    const first = group
      .flatMap((node) => full.get(node))
      .find(
        (edge) =>
          edge.kind === "type" &&
          members.has(edge.target) &&
          !runtime.get(edge.source)?.some((other) => other.target === edge.target),
      );
    if (first) typeCycles.push(finding("CYCLE_TYPE", closePath(first, full, members), group));
  }
  return { runtimeCycles, typeCycles, allGroups };
}
