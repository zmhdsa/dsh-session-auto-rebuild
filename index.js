import Schema from '@deepseek-ai/schemastery';
import { z } from 'zod';
import { LlmError, createUserMessage } from '@deepseek-ai/dsh-llm';
import { setSandboxMode } from '@deepseek-ai/dsh-sandbox-policy';
import { setApprovalPolicy } from '@deepseek-ai/dsh-user-approval';
import { installRecovery } from './engine.js';

export const inject = [
  'agents', 'sessionController', 'sessionProjections', 'agentPresets',
  'workingDirectory', 'sandboxPolicy', 'approval', 'permissionPresets',
];

export const Config = Schema.object({
  enabled: Schema.boolean().default(true).description('启用：遇到会话轮数上限后自动新建并续接'),
  providers: Schema.array(Schema.string()).default([]).description('仅匹配这些提供商 ID；留空匹配所有提供商的具体轮数错误'),
  maxConsecutiveRebuilds: Schema.number().step(1).min(1).max(5).default(2).description('新会话没有成功回复就再次触顶时，最多连续重建次数'),
  contextMaxChars: Schema.number().step(1).min(8000).max(120000).default(48000).description('带入新会话的文本上下文字符上限'),
});

const markerSchema = z.object({
  version: z.literal(1),
  sourceSessionId: z.string(),
  targetSessionId: z.string(),
  rootSessionId: z.string(),
  generation: z.number().int().positive(),
  consecutive: z.number().int().positive(),
  createdAt: z.number().int().nonnegative(),
});
const stateSchema = z.object({
  sessionId: z.string(),
  inheritedEventCount: z.number().int().nonnegative(),
  lineage: markerSchema.nullable(),
  progressed: z.boolean(),
  lastTurnEndSeq: z.number().int().nonnegative().nullable(),
});

export async function apply(ctx, config) {
  await installRecovery(ctx, config, {
    stateSchema,
    viewSchema: markerSchema.nullable(),
    createUserMessage,
    failureError: failure => LlmError.fromFailure(failure),
    setSandboxMode,
    setApprovalPolicy,
  });
}