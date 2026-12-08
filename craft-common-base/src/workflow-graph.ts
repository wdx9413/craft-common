/**
 * Dynamic Workflow Graph — a small, deterministic graph carrier for SDLC work.
 *
 * This is the shared base for Craft's workflow concepts and the Super Code
 * skills (sc-loop / sc-orchestrate). It is deliberately pure: it holds no I/O,
 * no timers, no clocks, and no Host-specific state. A caller supplies the
 * observed facts; the graph decides what is allowed to run next. That is what
 * makes a workflow inspectable, replayable, and safe to put on a resume path.
 *
 * Why a graph rather than a list of steps:
 *   - a stage can branch on an observed outcome (condition, retry, human gate);
 *   - independent work can fan out and be joined with an explicit policy;
 *   - a bounded loop can revisit a stage without making dependency resolution
 *     unbounded — the iteration budget lives in the graph, not in the executor.
 *
 * The dependency relation (`depends_on`) stays an acyclic DAG. Runtime feedback
 * is an explicit edge kind (`retry`, `human_resume`, `loop`) with a budget, so a
 * cycle can only exist where a human or a bound can stop it.
 */
import type { JsonObject } from "craft-common-store-local/store";

export const GRAPH_NODE_TYPES = [
  "action", "condition", "parallel", "human_gate", "retry", "loop", "compensation", "subworkflow",
] as const;
export type GraphNodeType = (typeof GRAPH_NODE_TYPES)[number];

export const GRAPH_EDGE_KINDS = [
  "success", "failure", "condition", "retry", "compensation", "human_resume", "loop",
] as const;
export type GraphEdgeKind = (typeof GRAPH_EDGE_KINDS)[number];

export const GRAPH_STATUSES = ["pending", "running", "passed", "failed", "blocked", "waiting", "skipped"] as const;
export type GraphNodeStatus = (typeof GRAPH_STATUSES)[number];

/** A node outcome carries a reason and evidence, never a body. */
export interface NodeOutcome {
  readonly status: "passed" | "failed" | "blocked";
  /** Stable reason code, so routing can branch on it without reading prose. */
  readonly reason?: string;
  /** Content-free references to evidence (command ids, digests, receipt ids). */
  readonly refs?: readonly string[];
}

export interface GraphNode extends JsonObject {
  readonly id: string;
  readonly type: GraphNodeType;
  readonly depends_on: readonly string[];
  readonly side_effect: "read_only" | "local_write" | "external_write" | "destructive";
  /** For `loop`: how many times this node may revisit its targets. */
  readonly max_iterations?: number;
  /** For `retry` / `loop`: which observed reason resumes the feedback edge. */
  readonly on_reason?: string;
}

export interface GraphEdge extends JsonObject {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly kind: GraphEdgeKind;
  /** Maximum traversals for a feedback edge; required for retry/loop/human_resume. */
  readonly max_attempts?: number;
  /** Stable predicate/ref name for a condition edge. */
  readonly predicate_ref?: string;
  readonly approval_ref?: string;
}

export interface WorkflowGraph extends JsonObject {
  readonly nodes: readonly GraphNode[];
  readonly edges: readonly GraphEdge[];
  readonly inputs?: JsonObject;
  readonly outputs?: JsonObject;
  readonly checkpoint_policy?: { readonly mode: "step" | "stage" | "none" };
}

export interface GraphRunState extends JsonObject {
  readonly run_id: string;
  readonly graph_digest: string;
  readonly statuses: Readonly<Record<string, GraphNodeStatus>>;
  /** Attempt counts for feedback edges, keyed by edge id. */
  readonly attempts: Readonly<Record<string, number>>;
  /** Results of finished nodes, keyed by node id. */
  readonly results: Readonly<Record<string, NodeOutcome>>;
  /** Nodes a human must approve before they may run. */
  readonly approvals: readonly string[];
  /** Nodes unlocked by a feedback edge: their dependencies were reset by a retry. */
  readonly unlocked: readonly string[];
  readonly status: "running" | "waiting" | "completed" | "failed" | "cancelled";
}

export const FEEDBACK_EDGES: ReadonlySet<GraphEdgeKind> = new Set(["retry", "loop", "human_resume"]);

function text(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${name} must be a non-empty string`);
  return value.trim();
}

function digest(value: unknown): string {
  // A stable JSON encoding is enough: both sides build the same object shape.
  return JSON.stringify(value);
}

/** Validate a graph and return a normalized copy. Throws on any illegal shape. */
export function normalizeGraph(raw: unknown): WorkflowGraph {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Workflow graph must be an object");
  const input = raw as JsonObject;
  const rawNodes = input.nodes;
  if (!Array.isArray(rawNodes) || !rawNodes.length) throw new Error("Workflow graph requires at least one node");

  const seen = new Set<string>();
  const nodes: GraphNode[] = rawNodes.map((entry, index) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error(`nodes[${index}] must be an object`);
    const node = entry as JsonObject;
    const id = text(node.id, `nodes[${index}].id`);
    if (seen.has(id)) throw new Error(`duplicate node id: ${id}`);
    seen.add(id);
    const type = text(node.type, `nodes[${index}].type`);
    if (!(GRAPH_NODE_TYPES as readonly string[]).includes(type)) throw new Error(`unsupported node type: ${type}`);
    const dependsOn = node.depends_on ?? [];
    if (!Array.isArray(dependsOn) || dependsOn.some((item) => typeof item !== "string")) {
      throw new Error(`nodes[${index}].depends_on must be an array of node ids`);
    }
    if (dependsOn.includes(id)) throw new Error(`node ${id} cannot depend on itself`);
    const sideEffect = text(node.side_effect ?? "read_only", `nodes[${index}].side_effect`);
    if (!["read_only", "local_write", "external_write", "destructive"].includes(sideEffect)) {
      throw new Error(`unsupported side_effect for ${id}: ${sideEffect}`);
    }
    if (type === "loop" || type === "retry") {
      const max = Number(node.max_iterations ?? node.max_attempts ?? 1);
      if (!Number.isInteger(max) || max < 1 || max > 100) throw new Error(`${type} node ${id} requires max_iterations between 1 and 100`);
    }
    return { ...node, id, type, depends_on: [...new Set(dependsOn as string[])].sort(), side_effect: sideEffect } as GraphNode;
  });

  for (const node of nodes) {
    for (const dep of node.depends_on) if (!seen.has(dep)) throw new Error(`node ${node.id} has unknown dependency: ${dep}`);
  }

  // A dependency cycle is illegal even if a feedback edge could break it: the
  // graph's topological order must be stable.
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const visit = (id: string): void => {
    if (visiting.has(id)) throw new Error(`graph contains a dependency cycle at ${id}`);
    if (visited.has(id)) return;
    visiting.add(id);
    for (const dep of byId.get(id)!.depends_on) visit(dep);
    visiting.delete(id);
    visited.add(id);
  };
  for (const node of nodes) visit(node.id);

  const rawEdges = input.edges ?? [];
  if (!Array.isArray(rawEdges)) throw new Error("edges must be an array");
  const edgeIds = new Set<string>();
  const edges: GraphEdge[] = rawEdges.map((entry, index) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error(`edges[${index}] must be an object`);
    const edge = entry as JsonObject;
    const id = text(edge.id ?? `edge_${index + 1}`, `edges[${index}].id`);
    if (edgeIds.has(id)) throw new Error(`duplicate edge id: ${id}`);
    edgeIds.add(id);
    const from = text(edge.from, `edges[${index}].from`);
    const to = text(edge.to, `edges[${index}].to`);
    if (!seen.has(from) || !seen.has(to)) throw new Error(`edge ${id} references an unknown node`);
    const kind = text(edge.kind, `edges[${index}].kind`);
    if (!(GRAPH_EDGE_KINDS as readonly string[]).includes(kind)) throw new Error(`edge ${id} has unsupported kind: ${kind}`);
    if (FEEDBACK_EDGES.has(kind as GraphEdgeKind)) {
      const max = Number(edge.max_attempts ?? 1);
      if (!Number.isInteger(max) || max < 1 || max > 100) throw new Error(`feedback edge ${id} requires max_attempts between 1 and 100`);
    }
    if (kind === "condition") text(edge.predicate_ref, `edges[${index}].predicate_ref`);
    if (kind === "human_resume") text(edge.approval_ref, `edges[${index}].approval_ref`);
    return { ...edge, id, from, to, kind, ...(FEEDBACK_EDGES.has(kind as GraphEdgeKind) ? { max_attempts: Number(edge.max_attempts ?? 1) } : {}) } as GraphEdge;
  });

  return {
    nodes,
    edges: edges.sort((left, right) => left.id.localeCompare(right.id)),
    ...(input.inputs === undefined ? {} : { inputs: input.inputs as JsonObject }),
    ...(input.outputs === undefined ? {} : { outputs: input.outputs as JsonObject }),
    checkpoint_policy: (input.checkpoint_policy as WorkflowGraph["checkpoint_policy"]) ?? { mode: "step" },
  };
}

/** Create a fresh run state for a graph. */
export function startRun(graph: WorkflowGraph, runId: string): GraphRunState {
  const normalized = normalizeGraph(graph);
  const statuses: Record<string, GraphNodeStatus> = {};
  for (const node of normalized.nodes) statuses[node.id] = "pending";
  return {
    run_id: text(runId, "run_id"),
    graph_digest: digest(normalized),
    statuses,
    attempts: {},
    results: {},
    approvals: [],
    unlocked: [],
    status: "running",
  };
}

/** Nodes whose dependencies have all passed and which are not blocked/waiting. */
export function readyNodes(graph: WorkflowGraph, state: GraphRunState): readonly string[] {
  const normalized = normalizeGraph(graph);
  const passed = (id: string): boolean => state.statuses[id] === "passed";
  return normalized.nodes
    .filter((node) => state.statuses[node.id] === "pending")
    .filter((node) => state.unlocked.includes(node.id) || node.depends_on.every(passed))
    .filter((node) => !state.approvals.includes(node.id))
    .map((node) => node.id);
}

/**
 * Apply a node outcome and compute the next state.
 *
 * Feedback edges (retry/loop/human_resume) are the only way a node can be
 * revisited, and each traversal consumes an attempt. Once exhausted, the run
 * fails closed with reason `feedback_exhausted` rather than looping forever.
 * Human gates mark the run `waiting` without consuming a loop budget.
 */
export function applyOutcome(
  graph: WorkflowGraph,
  state: GraphRunState,
  nodeId: string,
  outcome: NodeOutcome,
): GraphRunState {
  const normalized = normalizeGraph(graph);
  if (!normalized.nodes.some((node) => node.id === nodeId)) throw new Error(`unknown node: ${nodeId}`);
  if (state.statuses[nodeId] !== "pending" && state.statuses[nodeId] !== "running") {
    throw new Error(`node ${nodeId} is ${state.statuses[nodeId]}, not active`);
  }

  const statuses = { ...state.statuses };
  const results = { ...state.results };
  const attempts = { ...state.attempts };
  const approvals = [...state.approvals];
  const unlocked = new Set(state.unlocked);
  statuses[nodeId] = outcome.status;
  results[nodeId] = outcome;

  const outgoing = normalized.edges.filter((edge) => edge.from === nodeId);
  const successEdges = outgoing.filter((edge) => edge.kind === "success" || edge.kind === "condition");
  const failureEdges = outgoing.filter((edge) => edge.kind === "failure");
  const feedbackEdges = outgoing.filter((edge) => FEEDBACK_EDGES.has(edge.kind));
  const canRetry = outcome.status === "failed" || outcome.status === "blocked";
  const matches = (edge: GraphEdge, reason?: string): boolean =>
    edge.on_reason === undefined || edge.on_reason === reason;

  const traverseFeedback = (edge: GraphEdge): GraphRunState => {
    const used = attempts[edge.id] ?? 0;
    const max = Number(edge.max_attempts ?? 1);
    if (used + 1 > max) return { ...state, statuses, results, attempts, approvals, status: "failed" };
    attempts[edge.id] = used + 1;
    statuses[edge.to] = "pending";
    unlocked.add(edge.to);
    // Re-running a loop reopens the node that sent it here.
    if (edge.kind === "loop") {
      statuses[nodeId] = "pending";
      unlocked.add(nodeId);
    }
    return { ...state, statuses, results, attempts, approvals, unlocked: [...unlocked], status: "running" };
  };

  // A failed node may be retried directly by a retry edge, or handed to a
  // failure edge that names a recovery stage (build fails -> fix runs).
  if (canRetry) {
    const edge = feedbackEdges.find((candidate) => candidate.kind === "retry" && matches(candidate, outcome.reason));
    if (edge) return traverseFeedback(edge);
    for (const failure of failureEdges) {
      statuses[failure.to] = "pending";
      unlocked.add(failure.to);
    }
  }

  // A successful node with a loop edge re-enters the loop target once, bounded
  // by the edge budget. This is how sc-loop revisits "build" after "fix".
  if (outcome.status === "passed") {
    const loop = feedbackEdges.find((candidate) => candidate.kind === "loop" && matches(candidate, outcome.reason));
    if (loop) return traverseFeedback(loop);
    unlocked.delete(nodeId);
    // A recovery stage reached through a failure edge is no longer needed.
    for (const edge of outgoing.filter((candidate) => candidate.kind === "failure")) {
      statuses[edge.to] = "skipped";
    }
    for (const edge of successEdges) {
      const target = byNode(normalized, edge.to);
      if (target?.type === "human_gate") {
        approvals.push(edge.to);
        statuses[edge.to] = "waiting";
      } else {
        statuses[edge.to] = "pending";
      }
    }
  }

  // Propagate failures through dependencies that have not run yet.
  if (canRetry) {
    for (const node of normalized.nodes) {
      if (node.id === nodeId || unlocked.has(node.id)) continue;
      if (state.statuses[node.id] === "pending" && node.depends_on.includes(nodeId)) statuses[node.id] = "blocked";
    }
  }

  const pending = normalized.nodes.some((node) => statuses[node.id] === "pending" || statuses[node.id] === "running");
  const waiting = normalized.nodes.some((node) => statuses[node.id] === "waiting");
  const anyFailure = canRetry && feedbackEdges.length === 0 && failureEdges.length === 0;
  const statusValue = waiting ? "waiting" : pending ? "running" : anyFailure ? "failed" : "completed";
  return { ...state, statuses, results, attempts, approvals, unlocked: [...unlocked], status: statusValue };
}

/** Record a human approval; the node becomes runnable. */
export function approve(graph: WorkflowGraph, state: GraphRunState, nodeId: string): GraphRunState {
  const normalized = normalizeGraph(graph);
  if (!normalized.nodes.some((node) => node.id === nodeId)) throw new Error(`unknown node: ${nodeId}`);
  if (!state.approvals.includes(nodeId)) throw new Error(`node ${nodeId} is not awaiting approval`);
  const approvals = state.approvals.filter((item) => item !== nodeId);
  const statuses = { ...state.statuses, [nodeId]: "pending" as GraphNodeStatus };
  const waiting = normalized.nodes.some((node) => statuses[node.id] === "waiting");
  return { ...state, statuses, approvals, status: waiting ? "waiting" : "running" };
}

/** Resume state from a checkpoint, verifying graph and run identity. */
export function resumeRun(graph: WorkflowGraph, checkpoint: GraphRunState): GraphRunState {
  const normalized = normalizeGraph(graph);
  if (checkpoint.graph_digest !== digest(normalized)) throw new Error("checkpoint graph digest does not match the workflow graph");
  return { ...checkpoint, status: checkpoint.status === "cancelled" ? "cancelled" : "running" };
}

function byNode(graph: WorkflowGraph, id: string): GraphNode | undefined {
  return graph.nodes.find((node) => node.id === id);
}
