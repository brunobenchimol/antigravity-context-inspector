import type { SessionSummary } from "../storage/driver.ts";
import type { SessionAnalysis } from "./analyzer.ts";
import type { PrimaryProfile } from "./mine-normalize.ts";
import type { ToolStepRecord } from "./steps.ts";

export interface MineSessionInput {
  summary: SessionSummary;
  analysis: SessionAnalysis;
  toolSteps: ToolStepRecord[];
}

export interface MineOptions {
  workspaceFilter?: string;
  minTurns?: number;
  days?: number;
  baselineT0Override?: number;
  domainPath?: string;
  includeSubagents?: boolean;
  nowMs?: number;
  baselineCandidates?: MineSessionInput[];
  externalCounts?: {
    subagentsIgnored?: number;
    skippedErrors?: number;
    skippedEmpty?: number;
  };
  elapsedMs?: number;
}

export interface MineHeaderSummary {
  validSessions: number;
  validTurns: number;
  discardedLowTurns: number;
  subagentsIgnored: number;
  skippedErrors: number;
  skippedEmpty: number;
  periodStartIso: string | null;
  periodEndIso: string | null;
  baselineT0: number;
  baselineOrigin: string;
  elapsedMs: number;
}

export interface IdleTaxMatrixRow {
  workspaceKey: string;
  workspaceLabel: string;
  profile: PrimaryProfile;
  sessions: number;
  turns: number;
  avgT0Fresh: number;
  pctMcpZero: number;
  busts: number;
  idleFreshEst: number;
  idleCacheEst: number;
}

export interface CommandStatRow {
  command: string;
  sessions: number;
  calls: number;
  errors: number;
  deltaTokensTotal: number;
  aucTotal: number;
}

export interface CommandChainRow {
  chain: string;
  kind: "bigram" | "trigram";
  sessions: number;
  occurrences: number;
}

export interface CoEditedPairRow {
  workspaceKey: string;
  workspaceLabel: string;
  fileA: string;
  fileB: string;
  sessions: number;
  workspaceSessions: number;
  pctWorkspace: number;
  calls: number;
  avgTurns: number;
}

export interface EarlyWorkspaceProbeRow {
  workspaceKey: string;
  workspaceLabel: string;
  sessions: number;
  withSubagentSessions: number;
  implicitProbeSessions: number;
  subagentAvgDelta: number;
  earlyReadAuc: number;
}

export interface EarlyReadFileRow {
  workspaceKey: string;
  workspaceLabel: string;
  filePath: string;
  sessions: number;
  readsT1T3: number;
  avgDeltaTokens: number;
  aucTotalT1T3: number;
}

export interface MineReport {
  header: MineHeaderSummary;
  idleTaxMatrix: IdleTaxMatrixRow[];
  topCommands: CommandStatRow[];
  topCommandChains: CommandChainRow[];
  coEditedPairs: CoEditedPairRow[];
  coEditMinSessionsThreshold: number;
  earlyProbeByWorkspace: EarlyWorkspaceProbeRow[];
  topEarlyReads: EarlyReadFileRow[];
}

export interface MineAccumulators {
  matrix: Map<
    string,
    {
      workspaceKey: string;
      workspaceLabel: string;
      profile: PrimaryProfile;
      sessions: number;
      turns: number;
      sumT0: number;
      mcpZeroSessions: number;
      busts: number;
      idleFreshEst: number;
      idleCacheEst: number;
    }
  >;
  cmd: Map<
    string,
    { sessions: Set<string>; calls: number; errors: number; deltaTokensTotal: number; aucTotal: number }
  >;
  chain: Map<
    string,
    { chain: string; kind: "bigram" | "trigram"; sessions: Set<string>; occurrences: number }
  >;
  wsSessionCounts: Map<string, number>;
  pair: Map<
    string,
    {
      workspaceKey: string;
      workspaceLabel: string;
      fileA: string;
      fileB: string;
      sessions: number;
      calls: number;
      sumTurns: number;
    }
  >;
  earlyWs: Map<
    string,
    {
      workspaceKey: string;
      workspaceLabel: string;
      sessions: number;
      withSubagentSessions: number;
      implicitProbeSessions: number;
      subagentCalls: number;
      subagentDeltaSum: number;
      earlyReadAuc: number;
    }
  >;
  earlyFile: Map<
    string,
    {
      workspaceKey: string;
      workspaceLabel: string;
      filePath: string;
      sessions: Set<string>;
      readsT1T3: number;
      deltaSum: number;
      aucTotalT1T3: number;
    }
  >;
}
