import assert from "node:assert/strict";
import test from "node:test";
import {
  GRAPH_MAX_ITERATIONS,
  applyOutcome,
  approve,
  cancelRun,
  normalizeGraph,
  readyNodes,
  resumeRun,
  startRun,
  type GraphRunState,
  type WorkflowGraph,
} from "../src/workflow-graph.ts";

/**
 * A dynamic workflow must be safe to put on a resume path: every branch is
 * explicit, every loop is bounded, and no Host state leaks into the carrier.
 * These tests assert the rules a graph can be trusted with, not a particular
 * orchestration UI.
 */
const action = (id: string, depends_on: string[] = []) => ({
  id,
  type: "action" as const,
  depends_on,
  side_effect: "local_write" as const,
});

test("normalizeGraph rejects cycles, unknown targets, and unbounded feedback", () => {
  assert.throws(() => normalizeGraph({ nodes: [], edges: [] }), /at least one node/u);
  assert.throws(() => normalizeGraph({ nodes: [action("a", ["b"]), action("b", ["a"])], edges: [] }), /dependency cycle/u);
  assert.throws(() => normalizeGraph({ nodes: [action("a")], edges: [{ id: "e", from: "a", to: "missing", kind: "success" }] }), /unknown node/u);
  assert.throws(() => normalizeGraph({
    nodes: [action("a")],
    edges: [{ id: "e", from: "a", to: "a", kind: "loop", max_attempts: 0 }],
  }), /max_attempts/u);
  // A feedback edge without a stated budget would let a graph express a loop
  // without saying how many times it may run.
  assert.throws(() => normalizeGraph({
    nodes: [action("a")],
    edges: [{ id: "e", from: "a", to: "a", kind: "loop" }],
  }), /explicit max_attempts/u);
  assert.throws(() => normalizeGraph({
    nodes: [{ id: "loop", type: "loop", depends_on: [], side_effect: "read_only", max_iterations: 0 }],
    edges: [],
  }), /max_iterations/u);
});

test("a cycle through failure edges alone is refused: it has no bound", () => {
  assert.throws(() => normalizeGraph({
    nodes: [action("a"), action("b", ["a"])],
    edges: [
      { id: "ab", from: "a", to: "b", kind: "failure" },
      { id: "ba", from: "b", to: "a", kind: "failure" },
    ],
  }), /unbounded cycle/u);
});

test("a cycle that contains a budgeted feedback edge is allowed", () => {
  const graph = normalizeGraph({
    nodes: [action("a"), action("b", ["a"])],
    edges: [
      { id: "ab", from: "a", to: "b", kind: "failure" },
      { id: "ba", from: "b", to: "a", kind: "loop", max_attempts: 3 },
    ],
  });
  assert.equal(graph.nodes.length, 2);
  assert.equal(graph.edges.length, 2);
});

test("a node that failed without a matching reason never reports itself as completed", () => {
  const graph: WorkflowGraph = {
    nodes: [action("a"), action("b", ["a"])],
    edges: [{ id: "ab", from: "a", to: "b", kind: "loop", max_attempts: 3, on_reason: "test_failed" }],
  };
  let state = startRun(graph, "run-reason");
  state = applyOutcome(graph, state, "a", { status: "failed", reason: "compile_error" });
  assert.equal(state.status, "failed", "a failure whose reason matches no feedback edge fails the run");
  assert.notEqual(state.status, "completed");
  assert.equal(state.terminal?.kind, "failed");
  assert.equal(state.terminal?.reason, "compile_error");
});

test("a failure edge fires only for the reason it names, even after a loop left nodes unlocked", () => {
  const graph: WorkflowGraph = {
    nodes: [action("build"), { id: "fix", type: "action", depends_on: ["build"], side_effect: "local_write" }],
    edges: [
      { id: "to-fix", from: "build", to: "fix", kind: "failure", on_reason: "test_failed" },
      { id: "again", from: "fix", to: "build", kind: "loop", max_attempts: 2 },
    ],
  };
  let state = startRun(graph, "run-stale-unlocked");
  state = applyOutcome(graph, state, "build", { status: "failed", reason: "test_failed" });
  assert.deepEqual(readyNodes(graph, state), ["fix"]);
  state = applyOutcome(graph, state, "fix", { status: "passed" });
  assert.ok(readyNodes(graph, state).includes("build"), "the loop re-enters build");
  assert.ok(state.unlocked.length > 0, "the loop left nodes unlocked");
  // compile_error matches no failure edge. The unlocked set from the earlier
  // loop must not be mistaken for a recovery path this outcome took.
  state = applyOutcome(graph, state, "build", { status: "failed", reason: "compile_error" });
  assert.equal(state.status, "failed");
  assert.equal(state.terminal?.kind, "failed");
  assert.equal(state.terminal?.reason, "compile_error");
});

test("a graph runs a bounded loop and ends with a reason when the budget is exhausted", () => {
  const graph: WorkflowGraph = {
    nodes: [
      action("build"),
      { id: "fix", type: "action", depends_on: ["build"], side_effect: "local_write" },
    ],
    edges: [
      { id: "next", from: "build", to: "fix", kind: "failure" },
      { id: "again", from: "fix", to: "build", kind: "loop", max_attempts: 2 },
    ],
  };
  let state = startRun(graph, "run-loop");
  assert.deepEqual(readyNodes(graph, state), ["build"]);
  state = applyOutcome(graph, state, "build", { status: "failed", reason: "test_failed" });
  assert.equal(state.status, "running");
  state = applyOutcome(graph, state, "fix", { status: "passed" });
  assert.ok(readyNodes(graph, state).includes("build"), "build is re-entered after fix");
  assert.equal(state.attempts["again"], 1);
  state = applyOutcome(graph, state, "build", { status: "failed", reason: "test_failed" });
  state = applyOutcome(graph, state, "fix", { status: "passed" });
  assert.equal(state.attempts["again"], 2);
  state = applyOutcome(graph, state, "build", { status: "failed", reason: "test_failed" });
  state = applyOutcome(graph, state, "fix", { status: "passed" });
  assert.equal(state.status, "failed", "a third loop traversal must exhaust the budget");
  assert.equal(state.terminal?.kind, "exhausted");
  assert.equal(state.terminal?.reason, "feedback_exhausted");
});

test("an explicit completion converges a condition-gated loop instead of re-entering it", () => {
  const graph: WorkflowGraph = {
    nodes: [action("body"), action("finish", ["body"]), action("discard", ["body"])],
    edges: [
      { id: "continue", from: "body", to: "body", kind: "loop", max_attempts: 3, predicate_ref: "again" },
      { id: "complete", from: "body", to: "finish", kind: "condition", predicate_ref: "completion" },
      { id: "not-complete", from: "body", to: "discard", kind: "condition", predicate_ref: "incomplete" },
    ],
  };
  let state = startRun(graph, "run-early-done");
  assert.throws(
    () => applyOutcome(graph, state, "body", { status: "passed", reason: "continue", predicate_results: { completion: false, incomplete: false } }),
    /needs predicate_results for again/u,
  );
  state = applyOutcome(graph, state, "body", { status: "passed", reason: "continue", predicate_results: { again: true, completion: false, incomplete: false } });
  assert.ok(readyNodes(graph, state).includes("body"));
  assert.equal(state.attempts["continue"], 1);
  // An explicit completion declines the loop edge (again:false). The loop
  // predicate falls through to the success branch so the graph can converge.
  state = applyOutcome(graph, state, "body", { status: "passed", reason: "done", predicate_results: { again: false, completion: true, incomplete: false } });
  assert.deepEqual(readyNodes(graph, state), ["finish"]);
  assert.equal(state.attempts["continue"], 1);
  state = applyOutcome(graph, state, "finish", { status: "passed" });
  assert.equal(state.status, "completed");
  assert.equal(state.terminal?.kind, "completed");
  assert.throws(() => applyOutcome(graph, state, "body", { status: "passed" }), /cannot be advanced|not active/u);
});

test("a node's own execution budget caps its edge budget", () => {
  const graph: WorkflowGraph = {
    nodes: [
      { id: "build", type: "action", depends_on: [], side_effect: "local_write", max_iterations: 1 },
      { id: "fix", type: "action", depends_on: ["build"], side_effect: "local_write" },
    ],
    edges: [
      { id: "next", from: "build", to: "fix", kind: "failure" },
      { id: "again", from: "fix", to: "build", kind: "loop", max_attempts: 10 },
    ],
  };
  let state = startRun(graph, "run-node-budget");
  state = applyOutcome(graph, state, "build", { status: "failed", reason: "test_failed" });
  state = applyOutcome(graph, state, "fix", { status: "passed" });
  state = applyOutcome(graph, state, "build", { status: "failed", reason: "test_failed" });
  // The node allows one execution; the edge allows ten traversals. The lower
  // wins, and the exhausted run refuses a further advance.
  assert.equal(state.terminal?.kind, "exhausted");
  assert.throws(() => applyOutcome(graph, state, "fix", { status: "passed" }), /cannot be advanced/u);
});

test("a human gate parks the run without consuming a loop budget", () => {
  const graph: WorkflowGraph = {
    nodes: [action("draft"), { id: "review", type: "human_gate", depends_on: ["draft"], side_effect: "read_only" }, action("ship", ["review"])],
    edges: [{ id: "gate", from: "draft", to: "review", kind: "success" }],
  };
  let state = startRun(graph, "run-gate");
  state = applyOutcome(graph, state, "draft", { status: "passed" });
  assert.equal(state.statuses["review"], "waiting");
  assert.equal(state.status, "waiting");
  assert.deepEqual(readyNodes(graph, state), []);
  state = approve(graph, state, "review");
  assert.equal(state.status, "running");
  assert.deepEqual(readyNodes(graph, state), ["review"]);
});

test("an effect that reaches outside the process waits for a human", () => {
  const graph: WorkflowGraph = {
    nodes: [{ id: "deploy", type: "action", depends_on: [], side_effect: "external_write" }],
    edges: [],
  };
  const state = startRun(graph, "run-effect");
  assert.deepEqual(readyNodes(graph, state), [], "an external effect may not run before it is approved");
  assert.equal(state.status, "waiting");
  assert.deepEqual(state.approvals, ["deploy"]);
  // A pending status is not permission: the outcome must fail closed too.
  assert.throws(() => applyOutcome(graph, state, "deploy", { status: "passed" }), /not ready/u);
  const granted = approve(graph, state, "deploy");
  assert.deepEqual(readyNodes(graph, granted), ["deploy"]);
  assert.deepEqual(granted.approvals, []);
  const executed = applyOutcome(graph, granted, "deploy", { status: "passed" });
  assert.equal(executed.status, "completed");
  assert.deepEqual(executed.granted, [], "the grant is consumed by its one execution");
});

test("condition edges are exclusive and route on what the caller observed", () => {
  // A lone condition edge has no counterpart, so nothing says which branch was
  // taken.
  assert.throws(() => normalizeGraph({
    nodes: [action("a"), action("b")],
    edges: [{ id: "ab", from: "a", to: "b", kind: "condition", predicate_ref: "green" }],
  }), /single condition edge/u);
  // Two condition edges with the same predicate could both be true.
  assert.throws(() => normalizeGraph({
    nodes: [action("a"), action("b"), action("c")],
    edges: [
      { id: "ab", from: "a", to: "b", kind: "condition", predicate_ref: "green" },
      { id: "ac", from: "a", to: "c", kind: "condition", predicate_ref: "green" },
    ],
  }), /same predicate/u);

  const graph: WorkflowGraph = {
    nodes: [action("a"), action("b"), action("c")],
    edges: [
      { id: "ab", from: "a", to: "b", kind: "condition", predicate_ref: "green" },
      { id: "ac", from: "a", to: "c", kind: "condition", predicate_ref: "red" },
    ],
  };
  let state = startRun(graph, "run-condition");
  assert.throws(() => applyOutcome(graph, state, "a", { status: "passed" }), /predicate_results/u);
  state = applyOutcome(graph, state, "a", { status: "passed", predicate_results: { green: true, red: false } });
  assert.deepEqual(readyNodes(graph, state), ["b"]);
  assert.equal(state.statuses["c"], "skipped", "the branch not taken is skipped, not left ready");

  // A false branch must not overwrite an already-passed sibling, or a shared
  // target that another condition selected.
  const reused = startRun(graph, "run-condition-reuse");
  let next = applyOutcome(graph, reused, "b", { status: "passed" });
  next = applyOutcome(graph, next, "a", { status: "passed", predicate_results: { green: false, red: true } });
  assert.equal(next.statuses["b"], "passed");
  assert.deepEqual(readyNodes(graph, next), ["c"]);

  const shared: WorkflowGraph = {
    nodes: [action("a"), action("b")],
    edges: [
      { id: "yes", from: "a", to: "b", kind: "condition", predicate_ref: "green" },
      { id: "no", from: "a", to: "b", kind: "condition", predicate_ref: "red" },
    ],
  };
  let sharedState = startRun(shared, "run-condition-shared");
  sharedState = applyOutcome(shared, sharedState, "a", { status: "passed", predicate_results: { green: true, red: false } });
  assert.deepEqual(readyNodes(shared, sharedState), ["b"]);
  assert.equal(sharedState.statuses["b"], "pending");
});

test("the graph digest ignores the order the nodes were written in", () => {
  const one = normalizeGraph({ nodes: [action("a"), action("b")], edges: [] });
  const two = normalizeGraph({ nodes: [action("b"), action("a")], edges: [] });
  assert.equal(startRun(one, "run-1").graph_digest, startRun(two, "run-2").graph_digest);
});

test("checkpoint resume rejects a graph that changed, and a cancelled run stays cancelled", () => {
  const graph: WorkflowGraph = { nodes: [action("a")], edges: [] };
  const state = startRun(graph, "run-checkpoint");
  assert.equal(resumeRun(graph, state).status, "running");
  assert.throws(() => resumeRun({ nodes: [action("a"), action("b")], edges: [] }, state), /graph digest/u);
  const cancelled = cancelRun(graph, state, "user_stopped");
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.terminal?.kind, "cancelled");
  assert.equal(resumeRun(graph, cancelled).status, "cancelled");
  assert.equal(cancelRun(graph, cancelled, "second_stop"), cancelled, "a terminal run is immutable, including to stop");
  const completed = applyOutcome(graph, startRun(graph, "run-completed"), "a", { status: "passed" });
  assert.equal(cancelRun(graph, completed, "late_stop"), completed, "cancel cannot rewrite a completed run");
});

test("the iteration budget has a stated ceiling", () => {
  assert.equal(GRAPH_MAX_ITERATIONS, 50);
  assert.throws(() => normalizeGraph({
    nodes: [action("a")],
    edges: [{ id: "e", from: "a", to: "a", kind: "loop", max_attempts: GRAPH_MAX_ITERATIONS + 1 }],
  }), /max_attempts/u);
});
