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
 * is an explicit edge kind (`retry`, `loop`, `human_resume`) with a budget, so a
 * cycle can only exist where a human or a bound can stop it.
 *
 * ### The rules this module enforces
 *
 *  - **No unbounded cycle.** A cycle through the edge graph must contain at
 *    least one budgeted feedback edge. A `failure` edge on its own cannot close
 *    a loop, so `build → fix → build` needs a `loop` edge with a budget.
 *  - **A feedback edge states its budget.** A default would let a graph express
 *    a loop without saying how many times it may run.
 *  - **A failure is a failure.** A node whose outcome failed and whose reason
 *    matched no feedback edge never reports itself as completed.
 *  - **Condition edges are exclusive.** A node may not carry two condition
 *    edges that could both be true, and the caller supplies the observed
 *    predicate results; the graph never guesses.
 *  - **A node's own budget caps its edge budget.** `max_iterations` counts
 *    executions; an edge's `max_attempts` counts traversals. The lower wins.
 *  - **A run records why it ended.** `terminal.reason` distinguishes exhausted,
 *    cancelled and failed, so "the loop ran out" is not the same as "it passed".
 */
import { stableDigest } from "./digest.ts";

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

/** How a run ended. Absent while the run is still going. */
export type GraphTerminalKind = "completed" | "exhausted" | "cancelled" | "failed";

export interface GraphTerminal {
  readonly kind: GraphTerminalKind;
  /** A stable reason code, so a reader can tell exhaustion from failure. */
  readonly reason?: string;
}

/** A node outcome carries a reason and evidence, never a body. */
export interface NodeOutcome {
  readonly status: "passed" | "failed" | "blocked";
  /** Stable reason code, so routing can branch on it without reading prose. */
  readonly reason?: string;
  /** Content-free references to evidence (command ids, digests, receipt ids). */
  readonly refs?: readonly string[];
  /**
   * Observed predicate results, keyed by the `predicate_ref` of a condition
   * edge. The graph never evaluates a predicate: the caller observed it.
   */
  readonly predicate_results?: Readonly<Record<string, boolean>>;
}

export interface GraphNode extends Record<string, unknown> {
  readonly id: string;
  readonly type: GraphNodeType;
  readonly depends_on: readonly string[];
  readonly side_effect: "read_only" | "local_write" | "external_write" | "destructive";
  /**
   * How many times this node may execute. Counts executions, so a caller maps
   * "run this stage at most M times" directly onto `max_iterations`.
   */
  readonly max_iterations?: number;
  /**
   * A declared completion that was not observed. `declared` is the agent saying
   * it is done; `verified` is a gate that checked. Keeping them apart is what
   * stops "I finished" from reading as "it passed".
   */
  readonly completion?: { readonly declared?: boolean; readonly verified?: boolean };
  /** A reference to the prompt this stage re-feeds; never the prompt itself. */
  readonly prompt_ref?: string;
  /** A reference to the observable condition that ends this stage. */
  readonly completion_ref?: string;
}

export interface GraphEdge extends Record<string, unknown> {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly kind: GraphEdgeKind;
  /** Maximum traversals for a feedback edge; required for retry/loop/human_resume. */
  readonly max_attempts?: number;
  /** Stable predicate name for a condition edge. */
  readonly predicate_ref?: string;
  readonly approval_ref?: string;
  /**
   * The failure reason this edge answers. An edge with a reason answers only
   * that reason; an edge without one answers any failure.
   */
  readonly on_reason?: string;
}

export interface WorkflowGraph extends Record<string, unknown> {
  readonly nodes: readonly GraphNode[];
  readonly edges: readonly GraphEdge[];
  readonly inputs?: Record<string, unknown>;
  readonly outputs?: Record<string, unknown>;
  readonly checkpoint_policy?: { readonly mode: "step" | "stage" | "none" };
}

export interface GraphRunState extends Record<string, unknown> {
  readonly run_id: string;
  readonly graph_digest: string;
  readonly statuses: Readonly<Record<string, GraphNodeStatus>>;
  /** Attempt counts for feedback edges, keyed by edge id. */
  readonly attempts: Readonly<Record<string, number>>;
  /** Results of finished nodes, keyed by node id. */
  readonly results: Readonly<Record<string, NodeOutcome>>;
  /** Nodes a human must approve before they may run. */
  readonly approvals: readonly string[];
  /** Nodes whose external effect a human has approved. Consumed after execution. */
  readonly granted: readonly string[];
  /** How many times each node has executed. */
  readonly executions: Readonly<Record<string, number>>;
  /** Nodes unlocked by a feedback edge: their dependencies were reset by a retry. */
  readonly unlocked: readonly string[];
  readonly status: "running" | "waiting" | "completed" | "failed" | "cancelled";
  /** How the run ended, and why. Absent while it is still going. */
  readonly terminal?: GraphTerminal;
}

export const FEEDBACK_EDGES: ReadonlySet<GraphEdgeKind> = new Set(["retry", "loop", "human_resume"]);
/** The upper bound on any iteration budget, in either unit. */
export const GRAPH_MAX_ITERATIONS = 50;
/** The default budget for a node that declares none. */
export const GRAPH_DEFAULT_ITERATIONS = 10;

function text(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${name} must be a non-empty string`);
  return value.trim();
}

/**
 * The digest of a graph. Sorted by id, so a graph that differs only in the
 * order its nodes were written in has the same digest — the difference is not a
 * change to the workflow.
 */
function graphDigest(graph: WorkflowGraph): string {
  return stableDigest({
    nodes: [...graph.nodes].sort((left, right) => left.id.localeCompare(right.id)),
    edges: [...graph.edges].sort((left, right) => left.id.localeCompare(right.id)),
    inputs: graph.inputs ?? {},
    outputs: graph.outputs ?? {},
    checkpoint_policy: graph.checkpoint_policy ?? { mode: "step" },
  });
}

/** Validate a graph and return a normalized copy. Throws on any illegal shape. */
export function normalizeGraph(raw: unknown): WorkflowGraph {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Workflow graph must be an object");
  const input = raw as Record<string, unknown>;
  const rawNodes = input.nodes;
  if (!Array.isArray(rawNodes) || !rawNodes.length) throw new Error("Workflow graph requires at least one node");

  const seen = new Set<string>();
  const nodes: GraphNode[] = rawNodes.map((entry, index) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error(`nodes[${index}] must be an object`);
    const node = entry as Record<string, unknown>;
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
      const max = Number(node.max_iterations ?? GRAPH_DEFAULT_ITERATIONS);
      if (!Number.isInteger(max) || max < 1 || max > GRAPH_MAX_ITERATIONS) {
        throw new Error(`${type} node ${id} requires max_iterations between 1 and ${GRAPH_MAX_ITERATIONS}`);
      }
    }
    return {
      ...node,
      id,
      type,
      depends_on: [...new Set(dependsOn as string[])].sort(),
      side_effect: sideEffect,
    } as GraphNode;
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
    const edge = entry as Record<string, unknown>;
    const id = text(edge.id ?? `edge_${index + 1}`, `edges[${index}].id`);
    if (edgeIds.has(id)) throw new Error(`duplicate edge id: ${id}`);
    edgeIds.add(id);
    const from = text(edge.from, `edges[${index}].from`);
    const to = text(edge.to, `edges[${index}].to`);
    if (!seen.has(from) || !seen.has(to)) throw new Error(`edge ${id} references an unknown node`);
    const kind = text(edge.kind, `edges[${index}].kind`);
    if (!(GRAPH_EDGE_KINDS as readonly string[]).includes(kind)) throw new Error(`edge ${id} has unsupported kind: ${kind}`);
    if (FEEDBACK_EDGES.has(kind as GraphEdgeKind)) {
      // A feedback edge must state its budget. Defaulting it would let a graph
      // express a loop without ever saying how many times it may run, which is
      // the difference between a bounded workflow and a spin.
      if (edge.max_attempts === undefined) throw new Error(`feedback edge ${id} requires an explicit max_attempts between 1 and ${GRAPH_MAX_ITERATIONS}`);
      const max = Number(edge.max_attempts);
      if (!Number.isInteger(max) || max < 1 || max > GRAPH_MAX_ITERATIONS) {
        throw new Error(`feedback edge ${id} requires max_attempts between 1 and ${GRAPH_MAX_ITERATIONS}`);
      }
    }
    if (kind === "condition") text(edge.predicate_ref, `edges[${index}].predicate_ref`);
    if (kind === "human_resume") text(edge.approval_ref, `edges[${index}].approval_ref`);
    return {
      ...edge,
      id,
      from,
      to,
      kind,
      ...(FEEDBACK_EDGES.has(kind as GraphEdgeKind) ? { max_attempts: Number(edge.max_attempts) } : {}),
    } as GraphEdge;
  });

  // Condition edges out of one node must be exclusive: a node that could take
  // two of them has no single next step, and the caller would be asked to
  // guess which one happened.
  const conditionsBySource = new Map<string, GraphEdge[]>();
  for (const edge of edges) {
    if (edge.kind !== "condition") continue;
    conditionsBySource.set(edge.from, [...(conditionsBySource.get(edge.from) ?? []), edge]);
  }
  for (const [from, conditions] of conditionsBySource) {
    const predicates = conditions.map((edge) => edge.predicate_ref);
    if (new Set(predicates).size !== predicates.length) {
      throw new Error(`node ${from} has two condition edges with the same predicate`);
    }
    if (predicates.length < 2) {
      throw new Error(`node ${from} has a single condition edge; a condition needs a counterpart to be exclusive`);
    }
  }

  // The edge graph may hold a cycle, and that is what a feedback edge is for.
  // A cycle without a budgeted feedback edge has no bound, so it is refused.
  const outgoing = new Map<string, GraphEdge[]>();
  for (const edge of edges) outgoing.set(edge.from, [...(outgoing.get(edge.from) ?? []), edge]);
  const activeEdges = new Set<string>();
  const pathEdges: GraphEdge[] = [];
  const walkEdges = (nodeId: string): void => {
    for (const edge of outgoing.get(nodeId) ?? []) {
      if (activeEdges.has(edge.id)) {
        const cycle = [...pathEdges.slice(pathEdges.findIndex((item) => item.id === edge.id)), edge];
        if (!cycle.some((item) => FEEDBACK_EDGES.has(item.kind as GraphEdgeKind))) {
          throw new Error(`workflow graph contains an unbounded cycle at ${edge.to}`);
        }
        continue;
      }
      activeEdges.add(edge.id);
      pathEdges.push(edge);
      walkEdges(edge.to);
      pathEdges.pop();
      activeEdges.delete(edge.id);
    }
  };
  for (const node of nodes) walkEdges(node.id);

  const graph: WorkflowGraph = {
    nodes: nodes.sort((left, right) => left.id.localeCompare(right.id)),
    edges: edges.sort((left, right) => left.id.localeCompare(right.id)),
    ...(input.inputs === undefined ? {} : { inputs: input.inputs as Record<string, unknown> }),
    ...(input.outputs === undefined ? {} : { outputs: input.outputs as Record<string, unknown> }),
    checkpoint_policy: (input.checkpoint_policy as WorkflowGraph["checkpoint_policy"]) ?? { mode: "step" },
  };
  return graph;
}

/** Create a fresh run state for a graph. */
export function startRun(graph: WorkflowGraph, runId: string): GraphRunState {
  const normalized = normalizeGraph(graph);
  const statuses: Record<string, GraphNodeStatus> = {};
  for (const node of normalized.nodes) statuses[node.id] = "pending";
  // An externally visible effect starts with a human approval pending. It is
  // not runnable until someone grants it; the grant is then consumed by the
  // one execution it authorizes.
  const approvals = normalized.nodes
    .filter((node) => ["external_write", "destructive"].includes(node.side_effect))
    .map((node) => node.id);
  return {
    run_id: text(runId, "run_id"),
    graph_digest: graphDigest(normalized),
    statuses,
    attempts: {},
    executions: {},
    results: {},
    approvals,
    granted: [],
    unlocked: [],
    status: approvals.length > 0 ? "waiting" : "running",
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
    // An effect that reaches outside the process needs a human's grant, which
    // is a separate field: `approvals` means "waiting", so using one list for
    // both meanings either parks the node forever or approves it implicitly.
    .filter((node) => !["external_write", "destructive"].includes(node.side_effect) || state.granted.includes(node.id))
    .map((node) => node.id);
}

/** Record a human approval; the node becomes runnable. */
export function approve(graph: WorkflowGraph, state: GraphRunState, nodeId: string): GraphRunState {
  const normalized = normalizeGraph(graph);
  if (!normalized.nodes.some((node) => node.id === nodeId)) throw new Error(`unknown node: ${nodeId}`);
  if (!state.approvals.includes(nodeId)) throw new Error(`node ${nodeId} is not awaiting approval`);
  if (state.terminal !== undefined || state.status === "cancelled" || state.status === "completed" || state.status === "failed") {
    throw new Error(`run ${state.run_id} is ${state.terminal?.kind ?? state.status} and cannot be approved`);
  }
  const approvals = state.approvals.filter((item) => item !== nodeId);
  const approved = normalized.nodes.find((item) => item.id === nodeId)!;
  const granted = approved.side_effect === "external_write" || approved.side_effect === "destructive"
    ? [...new Set([...state.granted, nodeId])]
    : state.granted;
  const statuses = { ...state.statuses, [nodeId]: "pending" as GraphNodeStatus };
  const waiting = normalized.nodes.some((node) => statuses[node.id] === "waiting");
  return { ...state, statuses, approvals, granted, status: waiting ? "waiting" : "running" };
}

/**
 * Apply a node outcome and compute the next state.
 *
 * Feedback edges (retry/loop/human_resume) are the only way a node can be
 * revisited, and each traversal consumes an attempt. Once exhausted, the run
 * ends with reason `feedback_exhausted` rather than looping forever. Human gates
 * park the run without consuming a loop budget.
 */
export function applyOutcome(
  graph: WorkflowGraph,
  state: GraphRunState,
  nodeId: string,
  outcome: NodeOutcome,
): GraphRunState {
  const normalized = normalizeGraph(graph);
  const node = normalized.nodes.find((item) => item.id === nodeId);
  if (!node) throw new Error(`unknown node: ${nodeId}`);
  if (state.statuses[nodeId] !== "pending" && state.statuses[nodeId] !== "running") {
    throw new Error(`node ${nodeId} is ${state.statuses[nodeId]}, not active`);
  }
  // A pending status is not permission. The runnable set is the same one a
  // caller was shown by `readyNodes`: it carries the human gate, the
  // dependency check and the external-effect approval. Without this check a
  // caller could advance a deploy node that no one had approved.
  if (!readyNodes(graph, state).includes(nodeId)) {
    throw new Error(`node ${nodeId} is not ready to run`);
  }
  // A terminal run is immutable. Without this, `advance` could turn a
  // cancelled/exhausted run back into "running" while leaving its terminal
  // reason in place — a state that contradicts itself and lets a worker skip
  // its completion gate.
  if (state.terminal !== undefined || state.status === "cancelled" || state.status === "completed" || state.status === "failed") {
    throw new Error(`run ${state.run_id} is ${state.terminal?.kind ?? state.status} and cannot be advanced`);
  }

  const statuses = { ...state.statuses };
  const results = { ...state.results };
  const attempts = { ...state.attempts };
  const approvals = [...state.approvals];
  // The grant is for one execution of this effect, not for the whole run.
  let granted = state.granted;
  const unlocked = new Set(state.unlocked);
  const executions = { ...state.executions };
  executions[nodeId] = (executions[nodeId] ?? 0) + 1;
  // A node's own budget counts its executions, so a caller can say "run this
  // stage at most M times" and have it mean exactly that.
  const nodeBudget = node.max_iterations === undefined ? Number.POSITIVE_INFINITY : Number(node.max_iterations);
  if (executions[nodeId] > nodeBudget) {
    return {
      ...state,
      statuses,
      results,
      attempts,
      approvals,
      granted,
      unlocked: [...unlocked],
      executions,
      status: "failed",
      terminal: { kind: "exhausted", reason: "node_budget_exhausted" },
    };
  }
  statuses[nodeId] = outcome.status;
  results[nodeId] = outcome;

  const outgoing = normalized.edges.filter((edge) => edge.from === nodeId);
  const successEdges = outgoing.filter((edge) => edge.kind === "success" || edge.kind === "condition");
  const failureEdges = outgoing.filter((edge) => edge.kind === "failure");
  const feedbackEdges = outgoing.filter((edge) => FEEDBACK_EDGES.has(edge.kind));
  const canRetry = outcome.status === "failed" || outcome.status === "blocked";
  const matches = (edge: GraphEdge): boolean => edge.on_reason === undefined || edge.on_reason === outcome.reason;

  /** The budget for a feedback edge: how many times it may be traversed. */
  const budgetFor = (edge: GraphEdge): number => Math.max(1, Number(edge.max_attempts ?? GRAPH_MAX_ITERATIONS));

  const traverseFeedback = (edge: GraphEdge): GraphRunState => {
    const used = attempts[edge.id] ?? 0;
    const max = budgetFor(edge);
    if (used + 1 > max) {
      return {
        ...state,
        statuses,
        results,
        attempts,
        approvals,
        granted,
        unlocked: [...unlocked],
        status: "failed",
        terminal: { kind: "exhausted", reason: "feedback_exhausted" },
      };
    }
    attempts[edge.id] = used + 1;
    statuses[edge.to] = "pending";
    unlocked.add(edge.to);
    // Re-running a loop reopens the node that sent it here.
    if (edge.kind === "loop") {
      statuses[nodeId] = "pending";
      unlocked.add(nodeId);
    }
    return { ...state, statuses, results, attempts, approvals, granted, executions, unlocked: [...unlocked], status: "running" };
  };

  // A failed node may be retried directly by a retry edge, or handed to a
  // failure edge that names a recovery stage (build fails -> fix runs). A
  // failure edge that names a reason only fires for that reason.
  let recovered = false;
  if (canRetry) {
    const edge = feedbackEdges.find((candidate) => candidate.kind === "retry" && matches(candidate));
    if (edge) return traverseFeedback(edge);
    for (const failure of failureEdges.filter(matches)) {
      recovered = true;
      statuses[failure.to] = "pending";
      unlocked.add(failure.to);
    }
  }

  // A successful node with a loop edge re-enters the loop target once, bounded
  // by the edge and node budgets. This is how sc-loop revisits "build" after
  // "fix". When a loop edge declares a predicate, the caller's observation
  // decides whether the loop continues; a false predicate lets the success
  // edges below run (so an explicit completion can converge the graph).
  if (outcome.status === "passed") {
    const predicateAllows = (edge: GraphEdge): boolean => {
      if (edge.predicate_ref === undefined) return true;
      const observed = outcome.predicate_results?.[edge.predicate_ref];
      if (observed === undefined) throw new Error(`edge ${edge.id} needs predicate_results for ${edge.predicate_ref}`);
      return observed;
    };
    const loop = feedbackEdges.find((candidate) => candidate.kind === "loop" && matches(candidate) && predicateAllows(candidate));
    // A non-matching loop edge is not a reason to stall: the success edges
    // below may still carry an explicit completion branch out of this node.
    // (Returning only when a loop actually fires is what makes `done` work.)
    if (loop) return traverseFeedback(loop);
    unlocked.delete(nodeId);
    // A recovery stage reached through a failure edge is no longer needed.
    for (const edge of failureEdges) {
      statuses[edge.to] = "skipped";
    }
    for (const edge of successEdges) {
      const target = normalized.nodes.find((item) => item.id === edge.to);
      if (target?.type === "human_gate") {
        approvals.push(edge.to);
        statuses[edge.to] = "waiting";
      } else if (edge.kind === "condition") {
        // The caller observed the predicates; the graph routes on them.
        const observed = outcome.predicate_results?.[edge.predicate_ref ?? ""];
        if (observed === undefined) {
          throw new Error(`condition edge ${edge.id} needs predicate_results for ${edge.predicate_ref}`);
        }
        // A false condition did not select its target. Mark that target only
        // while it is still pending: a node that already passed (or a shared
        // target picked by another edge) must not be overwritten or re-run.
        if (!observed) {
          if (statuses[edge.to] === "pending") statuses[edge.to] = "skipped";
          continue;
        }
        if (statuses[edge.to] === "skipped") statuses[edge.to] = "pending";
      } else {
        statuses[edge.to] = "pending";
      }
    }
  }

  // Propagate failures through dependencies that have not run yet.
  if (canRetry) {
    for (const candidate of normalized.nodes) {
      if (candidate.id === nodeId || unlocked.has(candidate.id)) continue;
      if (state.statuses[candidate.id] === "pending" && candidate.depends_on.includes(nodeId)) statuses[candidate.id] = "blocked";
    }
  }

  const pending = normalized.nodes.some((item) => statuses[item.id] === "pending" || statuses[item.id] === "running");
  const waiting = normalized.nodes.some((item) => statuses[item.id] === "waiting");
  // A run that failed and took no recovery path is a failure. The question is
  // whether this outcome *did* take one, not whether such a path exists
  // somewhere in the graph — and not whether an earlier step left a node
  // unlocked, because `unlocked` is cumulative and stays set across a run.
  const failedRun = canRetry && !recovered;
  // A failure that took no recovery path ends the run even when a feedback edge
  // had left other nodes pending: they belong to a run that is already over.
  const statusValue = failedRun ? "failed" : waiting ? "waiting" : pending ? "running" : "completed";
  const terminal: GraphTerminal | undefined = failedRun
    ? { kind: "failed", reason: outcome.reason ?? "node_failed" }
    : statusValue === "completed"
      ? { kind: "completed" }
      : undefined;
  return {
    ...state,
    statuses,
    results,
    attempts,
    approvals,
    granted: granted.filter((item) => item !== nodeId),
    executions,
    unlocked: [...unlocked],
    status: statusValue,
    ...(terminal === undefined ? {} : { terminal }),
  };
}

/** Cancel a run. A terminal run is immutable; a cancelled run never resumes. */
export function cancelRun(graph: WorkflowGraph, state: GraphRunState, reason = "cancelled"): GraphRunState {
  const normalized = normalizeGraph(graph);
  if (!normalized.nodes.length) throw new Error("Workflow graph requires at least one node");
  if (state.terminal !== undefined || state.status === "cancelled" || state.status === "completed" || state.status === "failed") {
    return state;
  }
  return { ...state, status: "cancelled", terminal: { kind: "cancelled", reason } };
}

/** Resume state from a checkpoint, verifying graph and run identity. */
export function resumeRun(graph: WorkflowGraph, checkpoint: GraphRunState): GraphRunState {
  const normalized = normalizeGraph(graph);
  if (checkpoint.graph_digest !== graphDigest(normalized)) throw new Error("checkpoint graph digest does not match the workflow graph");
  if (checkpoint.terminal?.kind === "cancelled") return { ...checkpoint, status: "cancelled" };
  return { ...checkpoint, status: checkpoint.status === "waiting" ? "waiting" : "running" };
}
