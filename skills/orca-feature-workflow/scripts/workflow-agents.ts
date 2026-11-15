// workflow.yaml assigns each worker stage to one role; that role names its provider and model.
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";

export type AgentChoice = { agent: "claude" | "codex"; model?: string; fallback?: boolean };
type Provider = AgentChoice["agent"];
const roleAgents = (workflow: any): boolean => {
  const agents = workflow?.agents;
  return !!agents && Object.keys(agents).length > 0 &&
    !["default_agent", "models", "planning"].some(key => key in agents) && !Array.isArray(agents.codex);
};

export function stageOwner(workflow: any, stage: string): { role: string; provider: Provider; model: string } {
  const owners = Object.entries(workflow?.agents ?? {}).filter(([, config]: [string, any]) => config?.stages?.includes(stage));
  if (owners.length !== 1) throw new Error(`${stage} must belong to exactly one configured agent`);
  const [role, config] = owners[0] as [string, any];
  if (config.provider !== "claude" && config.provider !== "codex" && !(role === "RD" && config.provider === "auto")) throw new Error(`${role} provider is invalid`);
  if (typeof config.model !== "string" || !/^[A-Za-z0-9._-]+$/.test(config.model)) throw new Error(`${role} model name is invalid`);
  // An "auto" RD not yet resolved for a Run (resolveRdAgent) works as Claude with its own model.
  return { role, provider: config.provider === "auto" ? "claude" : config.provider, model: config.model };
}

// Only RD may be "auto": it takes the agent chosen for this Run (runner.json rd_agent; none recorded: Claude).
// Claude keeps RD's model; Codex takes the shared Codex model, and RD's Claude model stays its fallback.
export function resolveRdAgent(workflow: any, chosen: Provider = "claude"): any {
  const rd = roleAgents(workflow) ? workflow.agents.RD : undefined;
  if (rd?.provider !== "auto") return workflow;
  const resolved = chosen === "claude" ? { ...rd, provider: "claude" }
    : { ...rd, provider: "codex", model: workflow?.defaults?.agent_fallback_models?.codex, fallback: rd.fallback?.provider === "claude" ? rd.fallback : { provider: "claude", model: rd.model } };
  return { ...workflow, agents: { ...workflow.agents, RD: resolved } };
}

// The agent a stage's worker gives split-off work to (research while writing a document, pieces of the development):
// the role's "subagent", or the one named for this stage under its "subagents". "fallback" is used when that one
// cannot run. Nothing set: the worker's own sub-agents, as before.
export type SubagentChoice = { provider: Provider; model: string; fallback?: { provider: Provider; model: string } };
export function stageSubagent(workflow: any, stage: string): SubagentChoice | undefined {
  if (!roleAgents(workflow) || !workflow?.stages?.[stage]) return undefined;
  const role = workflow.agents[stageOwner(workflow, stage).role];
  const chosen = role?.subagents?.[stage] ?? role?.subagent;
  if (chosen === undefined || chosen === null) return undefined;
  const valid = (choice: any) => (choice?.provider === "claude" || choice?.provider === "codex") && typeof choice.model === "string" && /^[A-Za-z0-9._-]+$/.test(choice.model);
  if (!valid(chosen) || chosen.fallback !== undefined && !valid(chosen.fallback)) throw new Error(`the sub-agent setting for ${stage} is invalid: each needs provider claude or codex and a model name`);
  return { provider: chosen.provider, model: chosen.model, ...(chosen.fallback ? { fallback: { provider: chosen.fallback.provider, model: chosen.fallback.model } } : {}) };
}

export function stageModelName(workflow: any, stage: string, provider: Provider): string | undefined {
  if (!roleAgents(workflow)) {
    const group = (workflow?.agents?.planning ?? []).includes(stage) ? "planning" : "execution";
    const legacy = workflow?.agents?.models?.[provider]?.[group];
    if (legacy === undefined) return undefined;
    if (typeof legacy !== "string" || !/^[A-Za-z0-9._-]+$/.test(legacy)) throw new Error(`${stage} ${provider} model name is invalid`);
    return legacy;
  }
  const owner = stageOwner(workflow, stage);
  // A role's own fallback (the Expert's) comes before the shared one.
  const own = workflow.agents[owner.role]?.fallback;
  const model = provider === owner.provider ? owner.model : own?.provider === provider ? own.model : workflow?.defaults?.agent_fallback_models?.[provider];
  if (typeof model !== "string" || !/^[A-Za-z0-9._-]+$/.test(model)) throw new Error(`${stage} ${provider} model name is invalid`);
  return model;
}

export const workerRole = (workflow: any, stage: string): string => workflow?.workers?.labels?.[stage] ?? workflow?.workers?.roles?.[stage] ??
  (roleAgents(workflow) && workflow?.stages?.[stage] ? stageOwner(workflow, stage).role : stage);
export const reusableRole = (workflow: any, stage: string): string | undefined => {
  if (!workflow?.stages?.[stage] && stage !== "research") return undefined; // retired in-flight stages keep their old Task, not a new author session
  const role = roleAgents(workflow) ? stageOwner(workflow, stage).role : workflow?.workers?.session_groups?.[stage] ?? workerRole(workflow, stage);
  return workflow?.workers?.reuse?.includes(role) ? role : undefined;
};
export const rolesReleasedAfter = (workflow: any, stage: string, outcome: string): string[] =>
  workflow?.workers?.release_after?.[stage]?.[outcome] ?? [];

// Codex has no "latest" alias, so a bare family name (astra, sol, luna) means the newest model of that
// family in the list Codex keeps of the models this account can use. Claude resolves its own aliases
// (fable, opus) to the latest model. A full model name is used as it is.
// Without the list (Codex never ran here) no model is named and Codex uses its own default.
export function codexModel(name: string, cacheFile = resolve(process.env.CODEX_HOME ?? resolve(homedir(), ".codex"), "models_cache.json")): string | undefined {
  if (!/^[a-z]+$/.test(name)) return name;
  if (!existsSync(cacheFile)) return undefined;
  const models = (JSON.parse(readFileSync(cacheFile, "utf8")).models ?? []) as Array<{ slug?: string; visibility?: string; priority?: number }>;
  const family = models.filter(model => model.visibility !== "hide" && typeof model.slug === "string" && model.slug.endsWith(`-${name}`))
    .sort((a, b) => (a.priority ?? Infinity) - (b.priority ?? Infinity));
  if (!family.length) throw new Error(`no Codex model of family "${name}" is available to this account`);
  return family[0].slug!;
}

// unavailable: an agent out of quota (workflow-quota.ts); the configured agent stays first, the other takes over only
// while it is out and the other is not.
export function stageAgent(workflow: any, runner: { worker_agent?: "claude" | "codex" } | undefined, stage: string, unavailable: (agent: "claude" | "codex") => boolean = () => false): AgentChoice {
  const owner = roleAgents(workflow) ? stageOwner(workflow, stage) : undefined;
  // --worker-agent changes the provider, while the configured role and session remain the same.
  const configuredAgent = runner?.worker_agent ?? owner?.provider ?? ((workflow?.agents?.codex ?? []).includes(stage) ? "codex" : workflow?.agents?.default_agent ?? "claude");
  if (configuredAgent !== "claude" && configuredAgent !== "codex") throw new Error(`unknown agent ${configuredAgent} for ${stage}`);
  const other = configuredAgent === "claude" ? "codex" : "claude";
  if (unavailable(configuredAgent) && unavailable(other)) throw new Error(`both agents are out of quota; ${stage} waits until one has quota again`);
  const fallback = unavailable(configuredAgent);
  const agent = fallback ? other : configuredAgent;
  const configured = stageModelName(workflow, stage, agent);
  return { agent, model: configured && agent === "codex" ? codexModel(configured) : configured, ...(fallback ? { fallback } : {}) };
}
