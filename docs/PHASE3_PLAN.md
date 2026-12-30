# NexusAI Knowledge Hub — Phase 3 Part B Plan

เอกสารนี้จัดทำขึ้นสำหรับ **Part B (ข้อ 5 และข้อ 6)** เพื่อใช้ตรวจสอบและอนุมัติก่อนแก้ไขโค้ดจริง
*(สถานะ: **Plan Only** — ยังไม่มีการแก้โค้ดใน Part B และยังไม่ได้เปลี่ยน default model `gemini-helium`)*

---

## ข้อ 5: แผน SQL Filtering และ Pagination โดยรักษาผล Authorization เท่าเดิม 100%

### 5.1 ปัญหาที่พบจริงในโค้ดปัจจุบัน

จากการตรวจสอบ `server/services/postgresRepository.ts` และ `server/app.ts` พบจุดที่โหลดข้อมูลทั้งตาราง (รวมฟิลด์ขนาดใหญ่) แล้วค่อยกรองใน memory:

| Layer / Route | ตำแหน่งไฟล์ | พฤติกรรมปัจจุบัน |
| --- | --- | --- |
| `PostgresRepository.listDocuments()` | `server/services/postgresRepository.ts:818` | `SELECT * FROM documents WHERE is_demo_data = FALSE ORDER BY updated_at DESC` (ดึง `raw_text` และ `pipeline` ทั้งหมด) |
| `PostgresRepository.listConversations()` | `server/services/postgresRepository.ts:1340` | `SELECT * FROM conversations WHERE is_demo_data = FALSE ORDER BY updated_at DESC` แล้วเรียก `hydrateConversations()` โหลด `messages` + `citations` ทั้งหมด |
| `PostgresRepository.listAgentExecutions()` | `server/services/postgresRepository.ts:1437` | `SELECT * FROM agent_executions WHERE is_demo_data = FALSE ORDER BY started_at DESC` (ดึง `steps`, `citations`, `final_output` ทั้งหมด) |
| `GET /api/dashboard/overview` | `server/app.ts:1085` | เรียก `listKnowledgeBases()`, `listDocuments()`, `listConversations()`, `listAgentExecutions()` พร้อมกันทั้งตาราง แล้ว slice 4–5 รายการและคำนวณ KPI ใน JS |
| `GET /api/knowledge-bases` | `server/app.ts:1338` | เรียก `listKnowledgeBases()` + `listDocuments()` ทั้งตารางเพื่อคำนวณ `documentCount` / `chunkCount` ต่อ KB |
| `GET /api/documents` | `server/app.ts:1486` | เรียก `listKnowledgeBases()` + `listDocuments()` ทั้งตารางแล้วกรองใน JS |
| `GET /api/conversations` | `server/app.ts:1858` | เรียก `listConversations()` ทั้งตารางแล้วกรอง `canAccessConversation` |
| `GET /api/agents` | `server/app.ts:2674` | เรียก `listAgentExecutions()` ทั้งตารางแล้วกรอง `canAccessAgentExecution` |
| `GET /api/evaluations` | `server/app.ts:2786` | เรียก `listKnowledgeBases()` + `listDocuments()` ทั้งตารางเพื่อตรวจสอบสิทธิ์ `filterAuthorizedEvaluations` |
| `GET /api/governance/findings` | `server/app.ts:3057` | เรียก `listAgentExecutions()` ทั้งตารางเพื่อดึงรายการที่ยังมี `pendingApproval` |
| `PATCH /api/knowledge-bases/:id` | `server/app.ts:1425` | เรียก `listDocuments()` ทั้งตารางแล้ว `.filter(d => d.knowledgeBaseId === existing.id)` |
| `loadAuthorizationMaps()` | `server/app.ts:266` | เรียก `listKnowledgeBases()` + `listDocuments()` ทั้งตารางเพื่อสร้าง `kbMap`/`docMap` (ควรทยอยแทนด้วย scoped lookup เฉพาะ IDs ที่จำเป็น) |

---

### 5.2 Authorization Scope ที่ต้องให้ผลเหมือน `server/core/security.ts` ทุกประการ

สร้าง helper แปลง `User` → `AuthorizationScope` ใช้ร่วมกันเป็นแหล่งความจริงเดียว:

```ts
export interface AuthorizationScope {
  userId: string;
  role: User['role'];
  isUnrestrictedDeptRole: boolean;      // Platform Administrator || Security Auditor
  isAdmin: boolean;                     // Platform Administrator
  canSeeAllAgentRuns: boolean;          // Platform Administrator || Security Auditor || AI Operator
  allowedDepartments: Department[];     // user.allowedDepartments
  allowedClassifications: DataClassification[]; // rank <= CLASSIFICATION_RANK[user.maxClassification]
}
```

กฎการ map ไปยัง SQL `WHERE` clause (ทุก query ต้องใช้ parameterized placeholders `$1, $2, ...` และบังคับ `is_demo_data = FALSE` ใน LIVE):

1. **Documents (dual-layer KB + Document check — ตรงกับ `isAuthorizedForKbAndDocument`)**
   ```sql
   FROM documents d
   INNER JOIN knowledge_bases kb
     ON kb.id = d.knowledge_base_id
    AND kb.is_demo_data = FALSE
   WHERE d.is_demo_data = FALSE
     AND d.classification = ANY($allowedClasses::text[])
     AND kb.classification = ANY($allowedClasses::text[])
     AND (
       $isUnrestrictedDeptRole = TRUE
       OR (
         d.department = ANY($allowedDepts::text[])
         AND kb.department = ANY($allowedDepts::text[])
       )
     )
   ```
   - ใช้ explicit column list **ไม่ดึง `d.raw_text`** ใน list/overview (คง `raw_text` ไว้เฉพาะ `getDocumentById` และ reindex)
   - กรณีไม่มี `kb` แม่ หรือ `kb.classification` เข้มกว่า `d.classification` ต้องถูกตัดออกเหมือน `kbMap.get(d.knowledgeBaseId)` ใน JS เดิม
   - หาก `allowedClassifications` หรือ `allowedDepartments` ว่าง (และไม่ใช่ unrestricted role) ให้ short-circuit คืน `{ items: [], total: 0 }` โดยไม่พลาดเงื่อนไข

2. **Knowledge Bases (`canReadKnowledgeBase`)**
   ```sql
   WHERE kb.is_demo_data = FALSE
     AND kb.classification = ANY($allowedClasses::text[])
     AND ($isUnrestrictedDeptRole = TRUE OR kb.department = ANY($allowedDepts::text[]))
   ```

3. **Conversations (`canAccessConversation`)**
   ```sql
   WHERE c.is_demo_data = FALSE
     AND ($isAdmin = TRUE OR (c.owner_id IS NOT NULL AND c.owner_id = $userId))
   ```
   - แถวที่ `owner_id IS NULL` จะไม่ถูกคืนให้ non-admin เหมือน `Boolean(conv.ownerId) && conv.ownerId === user.id`
   - ใน list/overview ใช้ subquery หรือ `LEFT JOIN` นับจำนวนข้อความ (`message_count`) แทนการ hydrate `messages` + `citations` ทั้งหมด:
     ```sql
     SELECT c.id, c.title, c.owner_id, c.knowledge_base_id, c.department_filter,
            c.model, c.is_demo_data, c.created_at, c.updated_at,
            (SELECT COUNT(*)::int FROM messages m WHERE m.conversation_id = c.id) AS message_count
     FROM conversations c
     WHERE ...
     ORDER BY c.updated_at DESC, c.id DESC
     LIMIT $limit OFFSET $offset
     ```

4. **Agent Executions (`canAccessAgentExecution`)**
   ```sql
   WHERE a.is_demo_data = FALSE
     AND ($canSeeAllAgentRuns = TRUE OR (a.owner_id IS NOT NULL AND a.owner_id = $userId))
   ```
   - สำหรับ list/overview สามารถส่ง summary fields (ไม่ดึง `steps` JSONB ขนาดใหญ่ หรือ `final_output` ยาวๆ หาก UI ไม่ได้ใช้จนกว่าจะกดดูรายละเอียด `/api/agents/runs/:id`)
   - สำหรับ `GET /api/governance/findings` ใช้ query เฉพาะ `WHERE a.is_demo_data = FALSE AND a.pending_approval IS NOT NULL ORDER BY a.started_at DESC LIMIT $limit`

5. **Deterministic Pagination Ordering**
   - ทุก list query ต้องมี tie-breaker ด้วย primary key `id DESC` เพื่อกันรายการซ้ำ/ตกหล่นเมื่อ timestamp เท่ากัน:
     - Documents: `ORDER BY d.updated_at DESC, d.id DESC`
     - Conversations: `ORDER BY c.updated_at DESC, c.id DESC`
     - Agent runs: `ORDER BY a.started_at DESC, a.id DESC`
   - Bounds: `limit = clamp(req.query.limit, 1, 100)` (default `25`), `offset = Math.max(0, floor(req.query.offset))`

---

### 5.3 Repository Interface (`DemoRepository` และ `PostgresRepository`)

เพิ่ม methods แบบ backward-compatible ใน `KnowledgeRepository` (`server/services/repository.ts`):

- `listAuthorizedDocumentsPage(scope, filters?, pagination?) → Promise<PagedResult<Omit<DocumentRecord, 'rawText'>>>`
- `getAuthorizedDocumentStats(scope) → Promise<{ totalDocuments: number; indexedChunks: number; failedDocuments: number; byKnowledgeBase: Record<string, { documentCount: number; chunkCount: number }> }>`
- `listAuthorizedConversationsPage(scope, filters?, pagination?) → Promise<PagedResult<ConversationSummary>>`
- `listAuthorizedAgentExecutionsPage(scope, filters?, pagination?) → Promise<PagedResult<AgentExecutionSummary>>`
- `listPendingAgentApprovals(limit?) → Promise<AgentExecution[]>` (สำหรับ `GET /api/governance/findings`)
- `listDocumentsByKnowledgeBaseId(kbId) → Promise<Omit<DocumentRecord, 'rawText'>[]>` (สำหรับ `PATCH /api/knowledge-bases/:id`)

**ความสอดคล้องของ 2 Repositories:**
- `PostgresRepository`: ทำงานใน SQL โดยใช้ `AuthorizationScope` + `JOIN` + `LIMIT/OFFSET` + `COUNT(*)` / `SUM(...)`
- `DemoRepository`: ใช้ pure helpers เดิมจาก `server/core/security.ts` (`isAuthorizedForKbAndDocument`, `canAccessConversation`, `canAccessAgentExecution`) เรียงลำดับและ slice ให้ตรงกันทุกประการ

---

### 5.4 KPI Counts & Totals (Dashboard และ Knowledge Bases)

1. **`GET /api/dashboard/overview`:**
   - **Document KPIs** ใช้ `WHERE` + `INNER JOIN knowledge_bases` ชุดเดียวกับ `listAuthorizedDocumentsPage`:
     ```sql
     SELECT
       COUNT(*)::int AS total_documents,
       COALESCE(SUM(CASE WHEN d.processing_status = 'Indexed' THEN d.chunk_count ELSE 0 END), 0)::int AS indexed_chunks,
       COUNT(*) FILTER (WHERE d.processing_status = 'Failed')::int AS failed_documents
     FROM documents d
     INNER JOIN knowledge_bases kb ON kb.id = d.knowledge_base_id AND kb.is_demo_data = FALSE
     WHERE ...same dual-layer auth predicate...
     ```
   - **Recent lists:** ใช้ `LIMIT 5` (documents, conversations) และ `LIMIT 4` (agent executions) ตรงจาก SQL
   - **LIVE `recommendedActions`:** คำนวณจาก `failed_documents` และ `COUNT(*) FILTER (WHERE status = 'Waiting for approval')` ภายใต้ auth scope เดียวกัน (ไม่ต้องโหลดแถวทั้งหมดมา `.filter()`)
   - **Knowledge Base count:** `SELECT COUNT(*)::int FROM knowledge_bases kb WHERE ...canReadKnowledgeBase...`

2. **`GET /api/knowledge-bases`:**
   - ใช้ `LEFT JOIN documents d` ที่มี dual-layer auth condition อยู่ **ใน `ON` clause** เพื่อคง KB ที่อ่านได้ (แสดง `0` หากไม่มีเอกสารที่อนุญาต) และไม่รั่วจำนวนเอกสาร Restricted/ต่างแผนก:
     ```sql
     SELECT kb.*,
            COUNT(d.id)::int AS document_count,
            COALESCE(SUM(CASE WHEN d.processing_status = 'Indexed' THEN d.chunk_count ELSE 0 END), 0)::int AS chunk_count
     FROM knowledge_bases kb
     LEFT JOIN documents d
       ON d.knowledge_base_id = kb.id
      AND d.is_demo_data = FALSE
      AND d.classification = ANY($allowedClasses::text[])
      AND ($isUnrestrictedDeptRole = TRUE OR d.department = ANY($allowedDepts::text[]))
     WHERE kb.is_demo_data = FALSE
       AND kb.classification = ANY($allowedClasses::text[])
       AND ($isUnrestrictedDeptRole = TRUE OR kb.department = ANY($allowedDepts::text[]))
     GROUP BY kb.id
     ORDER BY kb.updated_at DESC, kb.id DESC
     ```

---

### 5.5 API & Frontend Changes

- **API endpoints:**
  - `GET /api/documents?limit=&offset=&knowledgeBaseId=&department=&classification=&status=&q=`
  - `GET /api/conversations?limit=&offset=`
  - `GET /api/agents?limit=&offset=`
  - Response: คืน `{ items, total, limit, offset }` (หรือเพิ่มฟิลด์ `total`, `limit`, `offset`, `hasMore` คู่กับ key เดิมอย่าง `documents` / `conversations` / `executions` เพื่อไม่ให้ client เดิมหรือ integration tests พังทันที)
- **Frontend (`src/services/api.ts`, `KnowledgeBasePage`, `AssistantPage`, `AgentsPage`):**
  - เพิ่ม optional pagination params ใน `api.listDocuments`, `api.listConversations`, `api.listAgents`
  - เพิ่มปุ่ม `Load more` หรือ prev/next controls แสดง `Showing X of Y` จาก `total` ที่ server ส่งกลับ
  - ไม่ต้องแก้ไข `OverviewPage.tsx` เพิ่มเติมหาก payload shape ของ `/api/dashboard/overview` คงเดิม

---

### 5.6 Database Indexes & Migration (`006_auth_pagination_indexes.sql`)

ตรวจเทียบกับ `database/migrations/002_full_enterprise_schema.sql`:
- มีอยู่แล้ว: `idx_kb_auth`, `idx_documents_kb_status`, `idx_documents_auth`, `idx_conversations_owner_updated`, `idx_agent_runs_owner_started`, `idx_agent_runs_status`
- แนะนำเพิ่มใน migration `006_auth_pagination_indexes.sql` (พร้อม `006_auth_pagination_indexes.down.sql`):
  ```sql
  CREATE INDEX IF NOT EXISTS idx_documents_live_updated
    ON documents (is_demo_data, updated_at DESC, id DESC);

  CREATE INDEX IF NOT EXISTS idx_documents_kb_dept_class_status
    ON documents (knowledge_base_id, department, classification, processing_status)
    WHERE is_demo_data = FALSE;

  CREATE INDEX IF NOT EXISTS idx_conversations_live_updated
    ON conversations (is_demo_data, updated_at DESC, id DESC);

  CREATE INDEX IF NOT EXISTS idx_agent_runs_live_started
    ON agent_executions (is_demo_data, started_at DESC, id DESC);

  CREATE INDEX IF NOT EXISTS idx_agent_runs_pending_approval
    ON agent_executions (started_at DESC, id DESC)
    WHERE is_demo_data = FALSE AND pending_approval IS NOT NULL;
  ```
  *(สำหรับ production ตารางใหญ่ให้รันแบบ `CREATE INDEX CONCURRENTLY` นอก transaction block เพื่อไม่ lock writes)*

---

### 5.7 Tests ที่พิสูจน์ว่าไม่มี Data Leaks

1. **Differential Parity Test (DemoRepository vs In-memory baseline):**
   - สร้าง fixture ครอบคลุม:
     - KB `Internal` ที่มีเอกสาร `Confidential` หรือ `Restricted` (ต้องไม่หลุดเมื่อ user max classification ต่ำกว่า)
     - KB `Confidential` ที่มีเอกสาร `Internal` (Department User max `Internal` ต้องไม่เห็นแม้เอกสารจะ `Internal` เพราะตก `kb.classification`!)
     - KB ต่างแผนกที่มีเอกสารแผนกตัวเอง (ต้องไม่เห็นเพราะตก `kb.department`)
     - Conversation และ AgentExecution ที่ `owner_id = NULL` (non-admin ต้องไม่เห็น)
     - Timestamp เท่ากันหลายแถว (ตรวจ pagination ข้ามหน้าไม่มีรายการซ้ำ/หาย)
   - ยืนยันผล `items`, `total`, `totalDocuments`, `indexedChunks`, `failedDocuments`, และ per-KB counts **เท่ากับ pure JS helpers ทุกบทบาททั้ง 5 roles**
2. **PostgreSQL SQL Tests (mock + live `postgres.live.test.ts`):**
   - ตรวจ SQL query string ต้องมี `INNER JOIN knowledge_bases`, ไม่มี `raw_text` ใน SELECT list ของ `listAuthorizedDocumentsPage`, และส่ง parameterized `$allowedClasses` / `$allowedDepts` / `$userId`
   - ทดสอบกับ PostgreSQL จริงใน CI (`postgres.live.test.ts`) ยืนยัน row count และ KPI totals ตรงกันทุก role และ `is_demo_data = TRUE` ไม่ปนในผล LIVE

---

### 5.8 ลำดับการ Rollout

1. **Migration:** Deploy `006_auth_pagination_indexes.sql` (non-blocking)
2. **Repository layer:** เพิ่ม methods แบบ paged + stats ใน `DemoRepository` และ `PostgresRepository` พร้อม parity + SQL tests (ยังไม่เปลี่ยน routes)
3. **Overview & KB stats:** สลับ `GET /api/dashboard/overview`, `GET /api/knowledge-bases`, `GET /api/governance/findings`, และ `PATCH /api/knowledge-bases/:id` ให้ใช้ SQL aggregation / `LIMIT`
4. **List endpoints & UI:** สลับ `GET /api/documents`, `GET /api/conversations`, `GET /api/agents` ให้รองรับ pagination และอัปเดต UI
5. **Cleanup & Verification:** ตรวจ `EXPLAIN (ANALYZE, BUFFERS)` บน staging dataset และทยอยลด full-table `listDocuments()` calls ที่เหลือ (`loadAuthorizationMaps`, `/api/evaluations`)

---

## ข้อ 6: แผน Fallback กรณี `gemini-helium` ถูกปลดระวาง (ยังไม่เปลี่ยน default model)

### 6.1 สถานะและวันเลิกใช้ของแต่ละโมเดล (ตรวจสอบจากเอกสาร Google ณ 29 ธ.ค. 2026)

| Model ID | สถานะใน `server/services/gemini.ts` | สถานะทางการจาก Google | วันเปิดตัว / Deprecation / Shutdown | หมายเหตุสำคัญ |
| --- | --- | --- | --- | --- |
| `gemini-helium` | **Default** + ใน allowlist | Active | เปิดตัว 18 ธ.ค. 2026 · **ยังไม่ประกาศวัน shutdown** | Context 1M, Output 65,536, ราคา paid tier **$1.50 / $7.50** ต่อ 1M tokens (thinking levels: `minimal`, `low`, `medium`, `high`, `xhigh`) |
| `gemini-4-hydrogen` | ใน allowlist | Active | GA 12 พ.ย. 2026 · **ยังไม่ประกาศวัน shutdown** | รุ่นก่อนหน้าของ Helium สำหรับ high-volume / agentic workflows |
| `gemini-4-neon` | ใน allowlist | Active | GA 18 พ.ย. 2026 · **ยังไม่ประกาศวัน shutdown** | Mid-tier frontier สมดุลคุณภาพและความเร็ว ($3.00 / $15.00 ต่อ 1M tokens) |
| `gemini-4-carbon` | ใน allowlist | Active | GA 10 พ.ย. 2026 · **ยังไม่ประกาศวัน shutdown** | Flagship heavy reasoning ($4.00 / $20.00 ต่อ 1M tokens); เป็นเป้าหมาย auto-route แทน `gemini-4-argon` |
| `gemini-3.5-flash-lite` | ใน allowlist | Active | **ยังไม่ประกาศวัน shutdown** (Vertex AI lifecycle คาดการณ์เร็วสุด 21 ก.ค. 2027+) | Low-latency / ประหยัดต้นทุน ($0.30 / $2.50 ต่อ 1M tokens) |
| `gemini-4-argon` | ยังอยู่ใน `SUPPORTED_GEMINI_GENERATION_MODELS` | **Deprecated / Auto-routed** | Deprecated **1 ธ.ค. 2026** · Auto-route/shutdown ใน Gemini API **15 ธ.ค. 2026** (Vertex AI lifecycle ทั่วไประบุ 13 ต.ค. 2027+) | **ไม่ใช่การพิมพ์ชื่อผิด** — เป็นประกาศจริงจาก Google: ไม่สามารถเลือกใน AI Studio และสร้างโปรเจกต์ใหม่เรียกไม่ได้แล้ว คำขอเดิมถูกส่งต่อไปยัง **`gemini-4-carbon`** และคิดราคา Carbon ($4.00 / $20.00 ต่อ 1M tokens) |
| `gemini-embedding-2` | Default + strict embedding allowlist | Active (GA) | เปิดตัวต้นปี 2026 · **ยังไม่ประกาศวัน shutdown** | ตัว preview (`embedding-2-preview`) ถูกปิดไปแล้ว 10 ส.ค. 2026; `gemini-embedding-001` มีกำหนดปิด 14 พ.ค. 2028 |

*(ข้อสังเกตที่พบในโค้ดปัจจุบัน — ยังไม่ได้แก้ไข: `server/data/seed.ts:107-109` ระบุราคา `gemini-helium` เป็น `$0.10 / $0.40`, `gemini-3.5-flash-lite` เป็น `$0.075 / $0.30`, `gemini-4-neon` เป็น `$1.25 / $5.00` ซึ่งไม่ตรงกับราคาปัจจุบันในเอกสาร Google)*

---

### 6.2 แหล่งอ้างอิงเอกสาร Google

- **Gemini API Deprecations & Shutdown Schedule (`ai.google.dev`):**
  - https://ai.google.dev/gemini-api/docs/deprecations
  - (Search citation redirect: `https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQH7ZM26EDlghxxG8UNNphlpCZoHSVFMePDHxJfLU68ndkV9we2DX76IzwQ7FW0GildzZS9O72SM6SRFL-n5FKotqCLtRD6RR_oZlEd09KL6l-hjr3qymRnh4C5gVvN6KQdC2DE=`)
- **Gemini API Models Overview (`ai.google.dev`):**
  - https://ai.google.dev/gemini-api/docs/models
  - (Search citation redirects:
    - `https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQHaEUixHxJLXsC_lQRmCvlPMOvso35ZocNmXqXj0BddOAuubUZLjJPpIQFumhMqMgkuYRiMTp-BLF2TnIPZWw9y0kKlIWPVmfidR0r1M46iOXJ49kNBuo5kCPc3dLhivBaii8p4_U7U`
    - `https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQEkT2wNKxroM_xhO4l6j5WlIX_pA_OdA9fwEOn_a_DeKAvSGkhMKr6LVNH1Y3OhDTnHrRUBFcERsNEib9fKZGkq9khjSyABqD7pRoG8sgKtSGtOz_k40dqB5A2_1iFV`)
- **Gemini API Pricing (`ai.google.dev`):**
  - https://ai.google.dev/gemini-api/docs/pricing
- **Vertex AI Model Versions & Lifecycle (`cloud.google.com`):**
  - https://cloud.google.com/vertex-ai/generative-ai/docs/learn/model-versions
  - (Search citation redirect: `https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQEzYK9roJU67qalF4w8ds-GgjWEN-apdoV-oCg6GjZLozFpNAU1QKRvpdgLAkwOLlMNdr9r7dUN1vrI9IPei5Wvm-UNxjlP8MQUI6x-ghChKP09WSxSesp1DYiTFbnXEQW1WjTIAxRmwOwXP6i5p2Ln4SHEfsAQXrQ5`)
- **Gemini Embeddings & Deprecation (`gemini-embedding-2` / `gemini-embedding-001`):**
  - https://ai.google.dev/gemini-api/docs/deprecations
  - (Search citation redirect: `https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQG1VTTVAKGEvWMgNy1vwp5dvJS1RFqxGuUr4AWdrUTSQnYoiZJHlgpLFgTuewq3xAIQi_R4KtF32Cvo_seG0VjnqGgiChnjGeRPGSYEcs103ES62A6KaTOZb_uaxCa2Ak2e7A4=`)

---

### 6.3 กลยุทธ์ Fallback เมื่อ `gemini-helium` มีประกาศปลดระวาง

1. **ไม่ทำ silent automatic fallback ข้ามโมเดลใน runtime** — เพื่อคงความชัดเจนด้านค่าใช้จ่าย (billing tier), คุณภาพคำตอบ และ explicit allowlist validation
2. **ตรวจจับล่วงหน้าอัตโนมัติ (Proactive Detection):**
   - รัน `npm run smoke:gemini` เป็น scheduled workflow รายสัปดาห์ เพื่อเรียก `ai.models.list()` (`verifyGeminiModelsWithProvider`) และทดสอบ generation + embedding (`vector(768)`)
   - ติดตามหน้า `ai.google.dev/gemini-api/docs/deprecations` ก่อนถึงวัน effective shutdown
3. **ลำดับการเลือกโมเดลสำรอง (เรียงตามความเหมาะสมกับ workload):**
   - **ตัวเลือกหลัก (คุณภาพ/ความเร็วสมดุล):** `gemini-4-neon` (GA, ไม่มีวัน shutdown)
   - **ตัวเลือกความเร็วสูง/งาน everyday & subagent:** `gemini-4-hydrogen` (หากยัง active ในวันนั้น)
   - **ตัวเลือกประหยัดต้นทุน/latency ต่ำ:** `gemini-3.5-flash-lite` (รองรับ high-volume, $0.30 / $2.50 ต่อ 1M tokens)
   - **ตัวเลือกงาน reasoning หนัก:** `gemini-4-carbon` (ราคาสูงกว่า)
4. **ขั้นตอนการสลับแบบ Config-Driven (Zero Code Change เมื่ออยู่ใน allowlist แล้ว):**
   - ขั้น 1: เพิ่มโมเดลสำรองเข้า `GEMINI_ALLOWED_MODELS` บน staging แล้วรัน Evaluation Dataset เปรียบเทียบ `groundedness`, `citationAccuracy`, `avgLatencyMs`, และ `estimatedCostUsd`
   - ขั้น 2: ปรับ `GEMINI_DEFAULT_MODEL` บน staging และรัน `npm run smoke:gemini` + `npm run smoke:staging`
   - ขั้น 3: Rollout ไป production ผ่าน env config และอัปเดตตาราง pricing ใน Settings ให้ตรงราคาปัจจุบัน
   - ขั้น 4: ในรอบถัดไปที่ได้รับอนุมัติ ให้พิจารณาถอด `gemini-4-argon` ออกจาก `SUPPORTED_GEMINI_GENERATION_MODELS` และย้ายไป `DEPRECATED_OR_PLACEHOLDER_MODEL_PATTERNS` เพื่อป้องกันไม่ให้โปรเจกต์เผลอตั้งค่าใช้งานรุ่นที่ถูก auto-route ไปคิดราคา Carbon โดยไม่รู้ตัว
5. **Embedding (`gemini-embedding-2`):** ไม่ต้องเปลี่ยนควบคู่กับ generation model แต่หากมีการเปลี่ยนรุ่น embedding ในอนาคต ต้องวางแผน re-index `document_chunks` ทั้งหมดเพราะ vector space ต่างกัน (ห้ามผสม embeddings คนละรุ่นในคอลัมน์ `vector(768)` เดียวกัน)
