import { isDeepStrictEqual } from "node:util";
import { RULES } from "../check-size.mjs";
import { phasePattern } from "./registry.mjs";

function compareEdges(a, b) {
  const key = ({ source, target, kind, syntax }) => JSON.stringify([source, target, kind, syntax]);
  return key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0;
}

// 相同声明可出现多次，每次匹配只能消耗一项。
function take(items, predicate) {
  const index = items.findIndex(predicate);
  if (index >= 0) return items.splice(index, 1)[0];
}

function checkChanges(label, expected, actual, errors) {
  const remaining = [...actual];
  for (const entry of expected) {
    if (!take(remaining, (row) => isDeepStrictEqual(row, entry))) {
      errors.push(`${label}应保留 ${JSON.stringify(entry)}`);
    }
  }
  for (const entry of remaining) errors.push(`${label}应移除 ${JSON.stringify(entry)}`);
}

export function compare(trusted, candidate, findings, phase) {
  const removed = [...trusted.entries];
  const unused = [...trusted.exceptions];
  if ((unused.length || phase !== undefined) && !phasePattern.test(phase)) {
    throw new Error("校验例外需要可信的当前阶段 --phase Pn-xx");
  }
  for (const row of [
    ...removed,
    ...unused,
    ...candidate.entries,
    ...candidate.exceptions,
    ...findings,
  ]) {
    if (row.ruleId === "CYCLE_RUNTIME") row.object.edges.sort(compareEdges);
  }
  const retained = [];
  const added = [];
  const worsened = [];
  const exceptions = [];
  const available = [...candidate.exceptions];
  const errors = [];
  const expected = [];
  for (const current of findings) {
    const sameObject = (row) => isDeepStrictEqual(row.object, current.object);
    const exact = (row) => row.ruleId === current.ruleId && sameObject(row);
    // 删除边后一个分量可能分裂。各新分量互不相交，且每条边都须来自同一旧分量。
    if (current.ruleId === "CYCLE_RUNTIME") {
      const parent = trusted.entries.find((entry) => {
        if (entry.ruleId !== current.ruleId) return false;
        const edges = [...entry.object.edges];
        return current.object.edges.every((edge) =>
          take(edges, (old) => isDeepStrictEqual(edge, old)),
        );
      });
      if (parent) {
        take(removed, (row) => row === parent);
        expected.push({ ...parent, object: current.object });
        retained.push({ ...current, previousEdges: parent.object.edges });
        continue;
      }
    }
    const old = take(removed, typeof current.object === "string" ? sameObject : exact);
    if (old && (exact(old) || RULES[current.ruleId]?.tier === "block_new")) {
      retained.push({ ...current, previous: old.ruleId });
      expected.push({ ...old, ruleId: current.ruleId });
      continue;
    }
    // 跨档特批不改变原有档位，回收后仍需恢复到原档或更低。
    if (old) expected.push(old);
    // 重复声明可分别批准。只消耗仍有效、且候选原样保留的可信记录。
    const approval = take(
      unused,
      (row) =>
        exact(row) &&
        phase <= row.retire &&
        take(available, (kept) => isDeepStrictEqual(row, kept)),
    );
    if (approval) {
      exceptions.push(approval);
      continue;
    }
    const expired = unused.find((row) => exact(row) && phase > row.retire);
    if (expired) errors.push(`例外已过期 ${JSON.stringify(expired)}`);
    if (old) worsened.push({ ...current, previous: old.ruleId });
    else added.push(current);
  }
  checkChanges("基线", expected, candidate.entries, errors);
  checkChanges("例外", exceptions, candidate.exceptions, errors);
  const exitCode = errors.length || added.length || worsened.length ? 1 : 0;
  return {
    retained,
    removed,
    added,
    worsened,
    exceptions,
    retiredExceptions: unused,
    errors,
    exitCode,
  };
}
