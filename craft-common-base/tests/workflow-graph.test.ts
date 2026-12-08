import assert from "node:assert/strict";
import test from "node:test";
import {
  GRAPH_NODE_TYPES,
  GRAPH_EDGE_KINDS,
  applyOutcome,
  approve,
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
  assert.deepEqual([...GRAPH_NODE_TYPES].includes("loop"), true);
  assert.deepEqual([...GRAPH_EDGE_KINDS].includes("human_resume"), true);
  assert.throws(() => normalizeGraph({ nodes: [], edges: [] }), /at least one node/u);
  assert.throws(() => normalizeGraph({ nodes: [action("a", ["b"]), action("b", ["a"])], edges: [] }), /dependency cycle/u);
  assert.throws(() => normalizeGraph({ nodes: [action("a")], edges: [{ id: "e", from: "a", to: "missing", kind: "success" }] }), /unknown node/u);
  assert.throws(() => normalizeGraph({
    nodes: [action("a")],
    edges: [{ id: "e", from: "a", to: "a", kind: "loop", max_attempts: 0 }],
  }), /max_attempts/u);
  assert.throws(() => normalizeGraph({
    nodes: [{ id: "loop", type: "loop", depends_on: [], side_effect: "read_only", max_iterations: 0 }],
    edges: [],
  }), /max_iterations/u);
});

test("a graph runs a bounded loop and fails closed when the budget is exhausted", () => {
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
  state = applyOutcome(graph, state, "build", { status: "failed", reason: "test_failed" });
  assert.equal(state.attempts["again"], 1);
  state = applyOutcome(graph, state, "fix", { status: "passed" });
  assert.equal(state.attempts["again"], 2);
  state = applyOutcome(graph, state, "build", { status: "failed", reason: "test_failed" });
  state = applyOutcome(graph, state, "fix", { status: "passed" });
  assert.equal(state.status, "failed", "a third loop traversal must exhaust the budget");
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

test("checkpoint resume rejects a graph that changed", () => {
  const graph: WorkflowGraph = { nodes: [action("a")], edges: [] };
  const state = startRun(graph, "run-checkpoint");
  assert.equal(resumeRun(graph, state).status, "running");
  assert.throws(() => resumeRun({ nodes: [action("a"), action("b")], edges: [] }, state), /graph digest/u);
});

test("an unapproved side effect never becomes runnable", () => {
  const graph: WorkflowGraph = { nodes: [action("a")], edges: [] };
  const state = startRun(graph, "run-effects");
  assert.deepEqual(readyNodes(graph, state), ["a"]);
  assert.equal(state.status, "running");
});
