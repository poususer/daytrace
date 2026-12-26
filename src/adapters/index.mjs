import * as claudeCode from './claude-code.mjs';
import * as codex from './codex.mjs';
import * as dsh from './dsh.mjs';
import * as git from './git.mjs';
import * as workbuddy from './workbuddy.mjs';

export const AGENT_ADAPTERS = [codex, workbuddy, dsh, claudeCode];
export const GIT_ADAPTER = git;
export const ALL_ADAPTERS = [...AGENT_ADAPTERS, GIT_ADAPTER];
