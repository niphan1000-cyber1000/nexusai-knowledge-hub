/**
 * Shared Zod schemas for request validation across API routes and forms.
 */
import { z } from 'zod';

export const DepartmentSchema = z.enum([
  'Information Technology',
  'Cybersecurity',
  'Human Resources',
  'Finance',
  'Legal and Compliance',
  'Operations',
  'Engineering',
  'Procurement',
  'Customer Support',
]);

export const ClassificationSchema = z.enum([
  'Public',
  'Internal',
  'Confidential',
  'Restricted',
]);

export const FileTypeSchema = z.enum(['txt', 'md', 'csv', 'json', 'pdf', 'docx']);

export const CreateKnowledgeBaseSchema = z.object({
  name: z.string().trim().min(2).max(100),
  description: z.string().trim().min(4).max(500),
  department: DepartmentSchema,
  classification: ClassificationSchema,
  owner: z.string().trim().min(2).max(80).default('Knowledge Operations'),
});

export const UpdateKnowledgeBaseSchema = CreateKnowledgeBaseSchema.partial();

export const UploadDocumentSchema = z.object({
  knowledgeBaseId: z.string().trim().min(1).max(80),
  title: z.string().trim().min(2).max(160),
  description: z.string().trim().max(600).default(''),
  department: DepartmentSchema,
  category: z.string().trim().min(2).max(60).default('General'),
  tags: z.array(z.string().trim().min(1).max(32)).max(12).default([]),
  owner: z.string().trim().min(2).max(80).default('Apex Knowledge Team'),
  classification: ClassificationSchema.default('Internal'),
  fileName: z.string().trim().min(1).max(180),
  fileSizeBytes: z.coerce.number().int().min(1).max(25 * 1024 * 1024),
  contentType: z.string().trim().max(160).optional(),
  content: z.string().max(2_000_000).default(''),
  contentBase64: z.string().max(36_000_000).optional(),
});

export const UpdateDocumentMetadataSchema = z.object({
  title: z.string().trim().min(2).max(160).optional(),
  description: z.string().trim().max(600).optional(),
  department: DepartmentSchema.optional(),
  category: z.string().trim().min(2).max(60).optional(),
  tags: z.array(z.string().trim().min(1).max(32)).max(12).optional(),
  classification: ClassificationSchema.optional(),
  owner: z.string().trim().min(2).max(80).optional(),
});

export const SearchRequestSchema = z.object({
  query: z.string().trim().min(1).max(500),
  mode: z.enum(['hybrid', 'keyword', 'vector']).default('hybrid'),
  topK: z.number().int().min(1).max(25).optional(),
  similarityThreshold: z.number().min(0).max(1).optional(),
  hybridWeight: z.number().min(0).max(1).optional(),
  maxContextChars: z.number().int().min(500).max(24000).optional(),
  rerankEnabled: z.boolean().optional(),
  knowledgeBaseIds: z.array(z.string().trim().min(1)).optional(),
  departments: z.array(DepartmentSchema).optional(),
  fileTypes: z.array(FileTypeSchema).optional(),
  classifications: z.array(ClassificationSchema).optional(),
  updatedAfter: z.string().optional(),
  allowLexicalFallback: z.boolean().default(false),
});

export const ChatQuerySchema = z.object({
  conversationId: z.string().trim().optional(),
  query: z.string().trim().min(1).max(2000),
  knowledgeBaseId: z.string().trim().default('all'),
  departmentFilter: z.union([DepartmentSchema, z.literal('All')]).default('All'),
  model: z.string().trim().min(2).max(60).optional(),
  searchMode: z.enum(['hybrid', 'keyword', 'vector']).default('hybrid'),
  topK: z.number().int().min(1).max(20).optional(),
  allowLexicalFallback: z.boolean().default(false),
});

export const AgentRunSchema = z.object({
  agentId: z.enum(['knowledge-research', 'document-analysis', 'it-support', 'policy-compliance']),
  objective: z.string().trim().min(4).max(1000),
  targetDocumentId: z.string().trim().optional(),
  departmentFilter: z.union([DepartmentSchema, z.literal('All')]).default('All'),
});

export const AgentApprovalSchema = z.object({
  decision: z.enum(['Approved', 'Rejected']),
  note: z.string().trim().max(400).default(''),
});

export const CreateEvaluationDatasetSchema = z.object({
  name: z.string().trim().min(2).max(120),
  description: z.string().trim().min(4).max(500),
  knowledgeBaseId: z.string().trim().min(1).max(80),
  testCases: z.array(
    z.object({
      id: z.string().trim().min(1).max(60).optional(),
      question: z.string().trim().min(4).max(500),
      expectedAnswer: z.string().trim().min(4).max(1500),
      expectedSourceTitles: z.array(z.string().trim().min(1)).default([]),
      department: DepartmentSchema,
      category: z.string().trim().min(2).max(60).default('General'),
    }),
  ).min(1).max(50),
});

export const RunEvaluationSchema = z.object({
  datasetId: z.string().trim().min(1).max(80),
  model: z.string().trim().min(2).max(60).optional(),
  passThreshold: z.number().min(0.1).max(1).default(0.65),
});

export const GovernanceScanSchema = z.object({
  text: z.string().trim().min(1).max(4000),
});

export const UpdateGovernanceFindingSchema = z.object({
  status: z.enum(['Open', 'In Remediation', 'Mitigated', 'Accepted Risk']),
  owner: z.string().trim().min(2).max(80).optional(),
});

export const UpdateSettingsSchema = z.object({
  general: z.object({
    workspaceName: z.string().trim().min(2).max(100),
    workspaceDescription: z.string().trim().max(400),
    defaultLanguage: z.string().trim().min(2).max(20),
    theme: z.literal('dark'),
    timezone: z.string().trim().min(2).max(60),
    appMode: z.enum(['DEMO', 'LIVE']),
  }).optional(),
  aiModel: z.object({
    defaultModel: z.string().trim().min(2).max(60),
    thinkingLevel: z.enum(['minimal', 'low', 'medium', 'high']),
    maxOutputTokens: z.number().int().min(128).max(8192),
    systemInstruction: z.string().trim().min(10).max(2000),
    streamingEnabled: z.boolean(),
    pricing: z.array(z.object({
      model: z.string().trim().min(2).max(60),
      inputPer1MTokensUsd: z.number().min(0).max(100),
      outputPer1MTokensUsd: z.number().min(0).max(200),
    })).min(1).max(12),
  }).optional(),
  retrieval: z.object({
    chunkSize: z.number().int().min(200).max(2400),
    chunkOverlap: z.number().int().min(0).max(600),
    topK: z.number().int().min(1).max(20),
    similarityThreshold: z.number().min(0).max(1),
    hybridWeight: z.number().min(0).max(1),
    maxContextChars: z.number().int().min(1000).max(24000),
    rerankingEnabled: z.boolean(),
  }).optional(),
  security: z.object({
    sessionTimeoutMinutes: z.number().int().min(5).max(480),
    maxDocumentSizeMb: z.number().int().min(1).max(25),
    allowedFileFormats: z.array(FileTypeSchema).min(1),
    dataRetentionDays: z.number().int().min(7).max(3650),
    chatRetentionDays: z.number().int().min(7).max(3650).optional(),
    logSensitivePrompts: z.boolean(),
    enforceServerSideRbac: z.boolean(),
  }).optional(),
});

export const RetentionPreviewSchema = z.object({
  auditRetentionDays: z.number().int().min(7).max(3650).optional(),
  chatRetentionDays: z.number().int().min(7).max(3650).optional(),
});

export const RetentionPurgeSchema = z.object({
  confirm: z.literal(true),
  auditRetentionDays: z.number().int().min(7).max(3650).optional(),
  chatRetentionDays: z.number().int().min(7).max(3650).optional(),
});

export function isSafeHttpUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
}
