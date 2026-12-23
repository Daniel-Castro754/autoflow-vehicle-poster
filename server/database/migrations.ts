import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'

type Migration = {
  version: number
  columns: Array<[string, string, string]>
  sql: string
}

const migrations: Migration[] = [
  {
    version: 1,
    columns: [
      ['vehicles', 'vehicle_type', "TEXT NOT NULL DEFAULT 'Carro/picape'"],
      ['vehicles', 'location', "TEXT NOT NULL DEFAULT ''"],
      ['vehicles', 'transmission', "TEXT NOT NULL DEFAULT 'Automático'"],
      ['vehicles', 'fuel_type', "TEXT NOT NULL DEFAULT 'Flex'"],
      ['vehicles', 'body_type', "TEXT NOT NULL DEFAULT 'Sedã'"],
      ['vehicles', 'exterior_color', "TEXT NOT NULL DEFAULT ''"],
      ['vehicles', 'interior_color', "TEXT NOT NULL DEFAULT ''"],
      ['vehicles', 'description', "TEXT NOT NULL DEFAULT ''"],
      ['vehicles', 'vehicle_condition', "TEXT NOT NULL DEFAULT ''"],
      ['publication_jobs', 'fill_report', "TEXT NOT NULL DEFAULT ''"],
      ['publication_jobs', 'extension_version', "TEXT NOT NULL DEFAULT ''"],
      ['publication_jobs', 'started_at', 'TEXT'],
      ['publication_jobs', 'filled_at', 'TEXT'],
      ['publication_jobs', 'removed_at', 'TEXT'],
      ['publication_jobs', 'extension_visible', 'INTEGER NOT NULL DEFAULT 1'],
      ['publication_jobs', 'attempt_count', 'INTEGER NOT NULL DEFAULT 0'],
      ['publication_jobs', 'queue_priority', 'INTEGER NOT NULL DEFAULT 0'],
      ['publication_jobs', 'paused', 'INTEGER NOT NULL DEFAULT 0'],
      ['publication_jobs', 'scheduled_at', 'TEXT'],
      ['publication_jobs', 'lease_token', 'TEXT'],
      ['publication_jobs', 'lease_owner', 'TEXT'],
      ['publication_jobs', 'lease_expires_at', 'TEXT'],
      ['publication_jobs', 'execution_tab_id', 'INTEGER'],
      ['publication_jobs', 'execution_document', 'TEXT'],
      ['publication_job_events', 'details', "TEXT NOT NULL DEFAULT '{}'"],
      ['vehicle_images', 'content_hash', "TEXT NOT NULL DEFAULT ''"],
      ['vehicles', 'sold_at', 'TEXT'],
      ['organization_settings', 'auto_advance', 'INTEGER NOT NULL DEFAULT 0'],
      ['organization_settings', 'fill_groups', 'INTEGER NOT NULL DEFAULT 0'],
      ['organization_settings', 'target_groups', "TEXT NOT NULL DEFAULT '[]'"],
      ['organization_settings', 'auto_publish', 'INTEGER NOT NULL DEFAULT 0'],
      ['organization_settings', 'stuck_timeout_minutes', 'INTEGER NOT NULL DEFAULT 15'],
      ['organization_settings', 'execution_interval_minutes', 'INTEGER NOT NULL DEFAULT 25'],
      ['publication_jobs', 'max_retries', 'INTEGER NOT NULL DEFAULT 3'],
      ['publication_jobs', 'retry_count', 'INTEGER NOT NULL DEFAULT 0'],
      ['organization_settings', 'auto_retry', 'INTEGER NOT NULL DEFAULT 0'],
      ['organization_settings', 'max_retries', 'INTEGER NOT NULL DEFAULT 3'],
      ['organization_settings', 'alert_telegram_token', "TEXT NOT NULL DEFAULT ''"],
      ['organization_settings', 'alert_telegram_chat_id', "TEXT NOT NULL DEFAULT ''"],
      ['organization_settings', 'alert_webhook_url', "TEXT NOT NULL DEFAULT ''"],
      ['organization_settings', 'auto_curate_groups', 'INTEGER NOT NULL DEFAULT 0'],
      ['organization_settings', 'gemini_api_key', "TEXT NOT NULL DEFAULT ''"],
      ['organization_settings', 'openai_api_key', "TEXT NOT NULL DEFAULT ''"],
      ['organization_settings', 'ai_provider', "TEXT NOT NULL DEFAULT 'auto'"],
    ],
    sql: `UPDATE publication_jobs SET queue_priority=id WHERE queue_priority=0;
  CREATE INDEX IF NOT EXISTS idx_publication_job_events_timeline ON publication_job_events (organization_id,publication_job_id,created_at,id);
  CREATE INDEX IF NOT EXISTS idx_vehicle_images_content_hash ON vehicle_images (organization_id,content_hash,vehicle_id);
  CREATE INDEX IF NOT EXISTS idx_publication_jobs_account_queue ON publication_jobs (organization_id,social_account_id,status,paused,queue_priority);
  CREATE INDEX IF NOT EXISTS idx_publication_jobs_vehicle_status ON publication_jobs (organization_id,vehicle_id,status);
  CREATE INDEX IF NOT EXISTS idx_publication_jobs_created ON publication_jobs (organization_id,social_account_id,created_at,status);
  CREATE INDEX IF NOT EXISTS idx_vehicles_org_updated ON vehicles (organization_id,updated_at DESC);
  CREATE INDEX IF NOT EXISTS idx_vehicles_status_updated ON vehicles (organization_id,status,updated_at DESC);
  CREATE INDEX IF NOT EXISTS idx_vehicle_images_vehicle_position ON vehicle_images (organization_id,vehicle_id,position,id);
  CREATE INDEX IF NOT EXISTS idx_social_accounts_org_user ON social_accounts (organization_id,user_id);
  CREATE INDEX IF NOT EXISTS idx_marketplace_groups_org_active_priority ON marketplace_groups (organization_id,active,priority,id);`,
  },
  { version: 2, columns: [['publication_jobs', 'last_lease_token', 'TEXT']], sql: '' },
  { version: 3, columns: [['publication_jobs', 'execution_document_id', 'TEXT']], sql: '' },
  {
    version: 4,
    columns: [['users', 'active', 'INTEGER NOT NULL DEFAULT 1']],
    sql: `CREATE TABLE IF NOT EXISTS auth_sessions (
    id TEXT PRIMARY KEY, user_id INTEGER NOT NULL, organization_id INTEGER NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, expires_at TEXT NOT NULL, revoked_at TEXT,
    FOREIGN KEY (user_id) REFERENCES users(id), FOREIGN KEY (organization_id) REFERENCES organizations(id)
  );
  CREATE INDEX IF NOT EXISTS idx_auth_sessions_user_active ON auth_sessions (user_id,revoked_at,expires_at);`,
  },
  {
    version: 5,
    columns: [],
    sql: `UPDATE organization_settings SET description_template='{ano} {marca} {modelo} {versao} com {km} km. Entre em contato para mais informações.'
    WHERE description_template='{ano} {marca} {modelo} {versao} com {km} km. Entre em contato para consultar disponibilidade.';`,
  },
  // Keep migrations 1–5 immutable for databases already opened by this branch.
  // Main added this checkpoint before schema versioning; ensureColumn handles both bases.
  { version: 6, columns: [['publication_jobs', 'publish_attempt_at', 'TEXT']], sql: '' },
  {
    version: 7,
    columns: [],
    sql: `
    UPDATE organizations SET name='AutoPrime Veículos' WHERE name='AutoPrime Ve'||char(65533)||'culos';
    UPDATE organization_settings SET default_location='São Paulo, SP' WHERE default_location='S'||char(65533)||'o Paulo, SP';
    UPDATE vehicles SET vehicle_type='Carro/picape' WHERE vehicle_type='Carro/Caminhonete';
    UPDATE vehicles SET vehicle_type='Outro' WHERE vehicle_type='Outro veículo';
    UPDATE vehicles SET exterior_color='Prateado' WHERE exterior_color='Prata';
    UPDATE vehicles SET interior_color='Preto' WHERE interior_color='' AND exterior_color!='';
  `,
  },
  {
    version: 8,
    columns: [],
    sql: `
    CREATE INDEX IF NOT EXISTS idx_publication_jobs_account_priority ON publication_jobs (organization_id,social_account_id,queue_priority,id);
    CREATE INDEX IF NOT EXISTS idx_publication_jobs_account_vehicle ON publication_jobs (organization_id,social_account_id,vehicle_id,status);
    CREATE INDEX IF NOT EXISTS idx_auth_sessions_expiry ON auth_sessions (datetime(expires_at));
    CREATE INDEX IF NOT EXISTS idx_auth_sessions_revoked ON auth_sessions (datetime(revoked_at)) WHERE revoked_at IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_publication_events_org_id ON publication_job_events (organization_id,id DESC);
  `,
  },
  {
    version: 9,
    columns: [
      ['organization_settings', 'autopilot_enabled', 'INTEGER NOT NULL DEFAULT 0'],
      ['organization_settings', 'autopilot_interval_minutes', 'INTEGER NOT NULL DEFAULT 5'],
      ['publication_jobs', 'near_timeout_alert_attempt', 'INTEGER NOT NULL DEFAULT -1'],
    ],
    sql: `CREATE TABLE IF NOT EXISTS autopilot_state (
      organization_id INTEGER PRIMARY KEY,
      lease_owner TEXT, lease_expires_at TEXT, next_run_at TEXT,
      last_started_at TEXT, last_finished_at TEXT, last_status TEXT,
      last_jobs_created INTEGER NOT NULL DEFAULT 0,
      FOREIGN KEY (organization_id) REFERENCES organizations(id)
    );
    CREATE INDEX IF NOT EXISTS idx_publication_events_org_time_type
      ON publication_job_events (organization_id,created_at,event_type);`,
  },
  {
    version: 10,
    columns: [
      ['social_accounts', 'automation_paused', 'INTEGER NOT NULL DEFAULT 0'],
      ['social_accounts', 'automation_pause_reason', "TEXT NOT NULL DEFAULT ''"],
      ['social_accounts', 'automation_paused_at', 'TEXT'],
      ['vehicles', 'stock_code', "TEXT NOT NULL DEFAULT ''"],
      ['vehicles', 'vin', "TEXT NOT NULL DEFAULT ''"],
    ],
    sql: `
    CREATE UNIQUE INDEX IF NOT EXISTS uq_vehicles_org_stock_code
      ON vehicles (organization_id,stock_code COLLATE NOCASE) WHERE trim(stock_code)<>'';
    CREATE UNIQUE INDEX IF NOT EXISTS uq_vehicles_org_vin
      ON vehicles (organization_id,vin COLLATE NOCASE) WHERE trim(vin)<>'';
    CREATE TABLE IF NOT EXISTS selector_health_events (
      id INTEGER PRIMARY KEY,
      organization_id INTEGER NOT NULL,
      social_account_id INTEGER NOT NULL,
      publication_job_id INTEGER,
      selector_config_version TEXT NOT NULL DEFAULT '',
      page_locale TEXT NOT NULL DEFAULT '',
      critical_total INTEGER NOT NULL DEFAULT 0,
      missing_count INTEGER NOT NULL DEFAULT 0,
      success_rate REAL NOT NULL DEFAULT 1,
      missing_fields TEXT NOT NULL DEFAULT '[]',
      severe INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (organization_id) REFERENCES organizations(id),
      FOREIGN KEY (social_account_id) REFERENCES social_accounts(id),
      FOREIGN KEY (publication_job_id) REFERENCES publication_jobs(id)
    );
    CREATE INDEX IF NOT EXISTS idx_selector_health_org_time
      ON selector_health_events (organization_id,created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_selector_health_account_time
      ON selector_health_events (organization_id,social_account_id,created_at DESC);
    `,
  },
  {
    version: 11,
    columns: [['users', 'google_subject', 'TEXT']],
    sql: `CREATE UNIQUE INDEX IF NOT EXISTS uq_users_google_subject
      ON users (google_subject) WHERE google_subject IS NOT NULL;`,
  },
  {
    version: 12,
    columns: [],
    // Existing conflicts require reconciliation; never silently delete a possibly published job.
    sql: `CREATE UNIQUE INDEX IF NOT EXISTS uq_publication_jobs_open_vehicle
      ON publication_jobs (organization_id,vehicle_id)
      WHERE status IN ('pending','filling','error','awaiting_confirmation','completed');`,
  },
  {
    version: 13,
    columns: [],
    sql: `CREATE TABLE IF NOT EXISTS extension_refresh_sessions (
      session_id TEXT PRIMARY KEY REFERENCES auth_sessions(id) ON DELETE CASCADE,
      secret_hash TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      rotated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_extension_refresh_expiry
      ON extension_refresh_sessions (expires_at);`,
  },
  {
    version: 14,
    columns: [],
    sql: `CREATE TABLE IF NOT EXISTS operational_incidents (
      id INTEGER PRIMARY KEY,
      organization_id INTEGER NOT NULL REFERENCES organizations(id),
      publication_job_id INTEGER NOT NULL REFERENCES publication_jobs(id) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK(kind IN ('publication_uncertain','execution_error','selector_drift','duplicate_risk','slow_execution')),
      severity TEXT NOT NULL CHECK(severity IN ('warning','critical')),
      status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','acknowledged','resolved')),
      summary TEXT NOT NULL,
      occurrence_count INTEGER NOT NULL DEFAULT 1,
      first_seen_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      last_seen_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      acknowledged_by INTEGER REFERENCES users(id),
      acknowledged_at TEXT,
      resolved_by INTEGER REFERENCES users(id),
      resolved_at TEXT,
      UNIQUE(organization_id,publication_job_id,kind)
    );
    CREATE INDEX IF NOT EXISTS idx_operational_incidents_queue
      ON operational_incidents (organization_id,status,severity,last_seen_at DESC);
    CREATE TABLE IF NOT EXISTS operational_incident_actions (
      id INTEGER PRIMARY KEY,
      organization_id INTEGER NOT NULL REFERENCES organizations(id),
      incident_id INTEGER NOT NULL REFERENCES operational_incidents(id) ON DELETE CASCADE,
      action TEXT NOT NULL CHECK(action IN ('opened','reopened','occurred','acknowledged','resolved','auto_resolved')),
      actor_user_id INTEGER REFERENCES users(id),
      note TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_operational_incident_actions_timeline
      ON operational_incident_actions (organization_id,incident_id,id DESC);
    INSERT OR IGNORE INTO operational_incidents
      (organization_id,publication_job_id,kind,severity,summary)
    SELECT organization_id,id,
      CASE WHEN status='awaiting_confirmation' THEN 'publication_uncertain' ELSE 'execution_error' END,
      CASE WHEN status='awaiting_confirmation' THEN 'critical' ELSE 'warning' END,
      CASE WHEN status='awaiting_confirmation'
        THEN 'Publicação pendente de confirmação: verifique o Facebook antes de repetir.'
        ELSE 'Trabalho em erro: revise a causa e decida se deve repetir.' END
    FROM publication_jobs
    WHERE status='error' OR (
      status='awaiting_confirmation' AND (
        publish_attempt_at IS NOT NULL OR
        CASE WHEN json_valid(fill_report)
          THEN json_extract(fill_report,'$.publishAttempted') = 1
          ELSE 0 END
      )
    );
    INSERT INTO operational_incident_actions (organization_id,incident_id,action,note)
    SELECT organization_id,id,'opened','Importado do estado atual durante a migração.'
    FROM operational_incidents i
    WHERE NOT EXISTS (
      SELECT 1 FROM operational_incident_actions a
      WHERE a.incident_id=i.id AND a.organization_id=i.organization_id
        AND a.action='opened' AND a.note='Importado do estado atual durante a migração.'
    );`,
  },
  {
    version: 15,
    columns: [
      ['marketplace_groups', 'city', "TEXT NOT NULL DEFAULT ''"],
      ['marketplace_groups', 'state', "TEXT NOT NULL DEFAULT ''"],
      ['marketplace_groups', 'member_count', 'INTEGER NOT NULL DEFAULT 0'],
      ['marketplace_groups', 'member_updated_at', 'TEXT'],
      ['marketplace_groups', 'privacy', "TEXT NOT NULL DEFAULT ''"],
    ],
    sql: `CREATE INDEX IF NOT EXISTS idx_groups_company_rank ON marketplace_groups (organization_id,active,priority);
    CREATE TABLE IF NOT EXISTS group_ranking_refresh (
      organization_id INTEGER PRIMARY KEY,
      confirmed_count INTEGER NOT NULL DEFAULT 0,
      refreshed_at TEXT,
      FOREIGN KEY (organization_id) REFERENCES organizations(id)
    );`,
  },
  {
    version: 16,
    columns: [],
    sql: `CREATE TABLE IF NOT EXISTS group_curation_history (
      id INTEGER PRIMARY KEY,
      organization_id INTEGER NOT NULL REFERENCES organizations(id),
      before_state TEXT NOT NULL,
      after_digest TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'manual',
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      undone_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_group_curation_history_org
      ON group_curation_history (organization_id,id DESC);`,
  },
  {
    version: 17,
    columns: [],
    sql: `CREATE TABLE IF NOT EXISTS ai_operation_previews (
      id TEXT PRIMARY KEY,
      organization_id INTEGER NOT NULL REFERENCES organizations(id),
      user_id INTEGER NOT NULL REFERENCES users(id),
      operation TEXT NOT NULL CHECK(operation IN ('batch_descriptions','manual_autopilot')),
      payload TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      expires_at TEXT NOT NULL,
      consumed_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_ai_operation_previews_scope
      ON ai_operation_previews (organization_id,user_id,operation,expires_at);`,
  },
  {
    version: 18,
    columns: [],
    sql: `CREATE TABLE IF NOT EXISTS ai_operation_history (
      id INTEGER PRIMARY KEY,
      organization_id INTEGER NOT NULL REFERENCES organizations(id),
      user_id INTEGER REFERENCES users(id),
      action TEXT NOT NULL,
      outcome TEXT NOT NULL CHECK(outcome IN ('preview','applied','rejected','tested','configured')),
      provider TEXT,
      items INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_ai_operation_history_org
      ON ai_operation_history (organization_id,id DESC);`,
  },
  {
    version: 19,
    columns: [],
    sql: `CREATE TABLE IF NOT EXISTS listing_text_previews (
      id TEXT PRIMARY KEY,
      organization_id INTEGER NOT NULL REFERENCES organizations(id),
      user_id INTEGER NOT NULL REFERENCES users(id),
      vehicle_id INTEGER NOT NULL REFERENCES vehicles(id) ON DELETE CASCADE,
      payload TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      expires_at TEXT NOT NULL,
      consumed_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_listing_text_previews_scope
      ON listing_text_previews (organization_id,user_id,vehicle_id,expires_at);`,
  },
  {
    version: 20,
    columns: [['vehicle_images', 'photo_category', "TEXT NOT NULL DEFAULT 'other'"]],
    sql: `CREATE TABLE IF NOT EXISTS vehicle_photo_selections (
      organization_id INTEGER NOT NULL REFERENCES organizations(id),
      vehicle_id INTEGER NOT NULL REFERENCES vehicles(id) ON DELETE CASCADE,
      photo_ids TEXT NOT NULL,
      inventory_fingerprint TEXT NOT NULL,
      approved_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (organization_id,vehicle_id)
    );
    CREATE INDEX IF NOT EXISTS idx_vehicle_photo_selections_org
      ON vehicle_photo_selections (organization_id,vehicle_id);`,
  },
  {
    version: 21,
    columns: [
      ['social_accounts', 'daily_limit_override', 'INTEGER'],
      ['social_accounts', 'execution_interval_minutes_override', 'INTEGER'],
    ],
    sql: '',
  },
  {
    version: 22,
    columns: [],
    sql: `CREATE TABLE IF NOT EXISTS publication_listing_ledger (
      id INTEGER PRIMARY KEY,
      organization_id INTEGER NOT NULL REFERENCES organizations(id),
      vehicle_id INTEGER NOT NULL REFERENCES vehicles(id) ON DELETE CASCADE,
      publication_job_id INTEGER NOT NULL REFERENCES publication_jobs(id) ON DELETE CASCADE,
      social_account_id INTEGER REFERENCES social_accounts(id),
      platform TEXT NOT NULL DEFAULT 'facebook_marketplace',
      external_listing_id TEXT,
      canonical_url TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','removed')),
      first_confirmed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      last_confirmed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      removed_at TEXT,
      UNIQUE (organization_id,publication_job_id),
      UNIQUE (organization_id,platform,external_listing_id)
    );
    CREATE INDEX IF NOT EXISTS idx_listing_ledger_vehicle_status
      ON publication_listing_ledger (organization_id,vehicle_id,status,last_confirmed_at DESC);
    CREATE INDEX IF NOT EXISTS idx_listing_ledger_account_status
      ON publication_listing_ledger (organization_id,social_account_id,status,last_confirmed_at DESC);
    INSERT OR IGNORE INTO publication_listing_ledger
      (organization_id,vehicle_id,publication_job_id,social_account_id,external_listing_id,canonical_url,status,first_confirmed_at,last_confirmed_at,removed_at)
    SELECT organization_id,vehicle_id,id,social_account_id,'',result_url,
      CASE WHEN status='removed' THEN 'removed' ELSE 'active' END,
      COALESCE(filled_at,updated_at,created_at),COALESCE(updated_at,filled_at,created_at),
      CASE WHEN status='removed' THEN COALESCE(removed_at,updated_at) ELSE NULL END
    FROM publication_jobs
    WHERE status IN ('completed','removed') AND COALESCE(result_url,'')!='';`,
  },
  {
    version: 23,
    columns: [],
    sql: `
    CREATE TABLE IF NOT EXISTS integration_credentials (
      id INTEGER PRIMARY KEY,
      organization_id INTEGER NOT NULL REFERENCES organizations(id),
      created_by INTEGER REFERENCES users(id),
      name TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      scopes TEXT NOT NULL DEFAULT '[]',
      active INTEGER NOT NULL DEFAULT 1,
      expires_at TEXT,
      last_used_at TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      revoked_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_integration_credentials_org_active
      ON integration_credentials (organization_id,active,expires_at);
    CREATE TABLE IF NOT EXISTS integration_audit_events (
      id INTEGER PRIMARY KEY,
      organization_id INTEGER NOT NULL REFERENCES organizations(id),
      credential_id INTEGER REFERENCES integration_credentials(id),
      actor_user_id INTEGER REFERENCES users(id),
      action TEXT NOT NULL,
      resource_type TEXT NOT NULL DEFAULT '',
      resource_id TEXT NOT NULL DEFAULT '',
      outcome TEXT NOT NULL CHECK(outcome IN ('allowed','denied','error')),
      request_id TEXT NOT NULL DEFAULT '',
      details TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_integration_audit_org_time
      ON integration_audit_events (organization_id,id DESC);
    CREATE INDEX IF NOT EXISTS idx_integration_audit_credential_time
      ON integration_audit_events (credential_id,id DESC);`,
  },
  {
    version: 24,
    columns: [['social_accounts', 'next_publication_allowed_at', 'TEXT']],
    sql: `CREATE TABLE IF NOT EXISTS published_ads (
      id INTEGER PRIMARY KEY,
      organization_id INTEGER NOT NULL REFERENCES organizations(id),
      vehicle_id INTEGER NOT NULL REFERENCES vehicles(id) ON DELETE CASCADE,
      publication_job_id INTEGER NOT NULL REFERENCES publication_jobs(id) ON DELETE CASCADE,
      listing_hash TEXT NOT NULL CHECK(length(listing_hash)=64),
      status TEXT NOT NULL DEFAULT 'queued'
        CHECK(status IN ('queued','published','removed')),
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      published_at TEXT,
      removed_at TEXT,
      UNIQUE(organization_id,publication_job_id)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_published_ads_active_hash
      ON published_ads(organization_id,listing_hash)
      WHERE status IN ('queued','published');
    CREATE INDEX IF NOT EXISTS idx_published_ads_vehicle
      ON published_ads(organization_id,vehicle_id,status);`,
  },
  {
    version: 25,
    columns: [['publication_jobs', 'variant_seed', 'INTEGER']],
    sql: '',
  },
  {
    version: 26,
    columns: [],
    sql: `CREATE TABLE IF NOT EXISTS google_stock_connections (
      organization_id INTEGER PRIMARY KEY REFERENCES organizations(id),
      spreadsheet_id TEXT NOT NULL DEFAULT '',
      root_folder_id TEXT NOT NULL DEFAULT '',
      refresh_token_enc TEXT NOT NULL DEFAULT '',
      connected_by INTEGER REFERENCES users(id),
      connected_at TEXT,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );`,
  },
  {
    version: 27,
    columns: [
      ['organization_settings', 'listing_expiry_enabled', 'INTEGER NOT NULL DEFAULT 1'],
      ['organization_settings', 'listing_expiry_days', 'INTEGER NOT NULL DEFAULT 4'],
      ['organization_settings', 'listing_expiry_warning', 'INTEGER NOT NULL DEFAULT 1'],
      ['publication_listing_ledger', 'expiry_review_until', 'TEXT'],
    ],
    sql: '',
  },
  {
    version: 28,
    columns: [],
    // Multiple intentional publication jobs may reference the same stock unit.
    // Per-job identity and the external listing ID remain unique.
    sql: `DROP INDEX IF EXISTS uq_publication_jobs_open_vehicle;
    DROP INDEX IF EXISTS idx_published_ads_active_hash;
    CREATE INDEX IF NOT EXISTS idx_published_ads_active_hash
      ON published_ads(organization_id,listing_hash)
      WHERE status IN ('queued','published');`,
  },
  {
    version: 29,
    columns: [['social_accounts', 'last_consumer_auto_run', 'INTEGER']],
    sql: '',
  },
  {
    version: 30,
    columns: [],
    sql: `CREATE TABLE IF NOT EXISTS consumer_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      organization_id INTEGER NOT NULL REFERENCES organizations(id),
      account_id INTEGER NOT NULL REFERENCES social_accounts(id) ON DELETE CASCADE,
      event_key TEXT NOT NULL CHECK(length(event_key)=64),
      code TEXT NOT NULL,
      observed_at INTEGER NOT NULL,
      received_at INTEGER NOT NULL,
      job_id INTEGER,
      queue_size INTEGER,
      http_status INTEGER,
      retry_after_seconds INTEGER,
      UNIQUE(organization_id,account_id,event_key)
    );
    CREATE INDEX IF NOT EXISTS idx_consumer_history_org_time ON consumer_history(organization_id,id DESC);
    CREATE INDEX IF NOT EXISTS idx_consumer_history_account_time ON consumer_history(organization_id,account_id,id DESC);
    CREATE INDEX IF NOT EXISTS idx_consumer_history_expiry ON consumer_history(observed_at);
    CREATE TABLE IF NOT EXISTS consumer_presence_checkpoint (
      organization_id INTEGER NOT NULL REFERENCES organizations(id),
      account_id INTEGER NOT NULL REFERENCES social_accounts(id) ON DELETE CASCADE,
      received_at INTEGER NOT NULL,
      auto_run INTEGER CHECK(auto_run IN (0,1)),
      PRIMARY KEY(organization_id,account_id)
    );`,
  },
  {
    version: 31,
    columns: [],
    sql: `CREATE TABLE IF NOT EXISTS telegram_monitor_settings (
      organization_id INTEGER PRIMARY KEY REFERENCES organizations(id),
      categories TEXT NOT NULL DEFAULT '[]',
      event_cursor INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS telegram_monitor_profiles (
      organization_id INTEGER NOT NULL REFERENCES organizations(id),
      account_id INTEGER NOT NULL REFERENCES social_accounts(id) ON DELETE CASCADE,
      online INTEGER NOT NULL CHECK(online IN (0,1)),
      changed_at INTEGER NOT NULL,
      PRIMARY KEY(organization_id,account_id)
    );
    CREATE TABLE IF NOT EXISTS telegram_monitor_delivery (
      organization_id INTEGER NOT NULL REFERENCES organizations(id),
      delivery_key TEXT NOT NULL,
      claimed_at INTEGER NOT NULL,
      outcome TEXT NOT NULL DEFAULT 'claimed' CHECK(outcome IN ('claimed','sent','failed')),
      PRIMARY KEY(organization_id,delivery_key)
    );
    CREATE INDEX IF NOT EXISTS idx_telegram_monitor_delivery_age ON telegram_monitor_delivery(claimed_at);`,
  },
  {
    version: 32,
    columns: [['organization_settings', 'deepseek_api_key', "TEXT NOT NULL DEFAULT ''"]],
    sql: '',
  },
  {
    version: 33,
    columns: [],
    sql: `CREATE TABLE IF NOT EXISTS telegram_commander (
      organization_id INTEGER PRIMARY KEY REFERENCES organizations(id),
      enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0,1)),
      user_ids TEXT NOT NULL DEFAULT '[]',
      bot_hash TEXT NOT NULL DEFAULT '',
      destination_hash TEXT NOT NULL DEFAULT '',
      revision INTEGER NOT NULL DEFAULT 0,
      activated_at INTEGER NOT NULL DEFAULT 0,
      next_offset INTEGER NOT NULL DEFAULT 0,
      last_update_at INTEGER NOT NULL DEFAULT 0,
      lease_owner TEXT NOT NULL DEFAULT '',
      lease_until INTEGER NOT NULL DEFAULT 0,
      last_poll_at INTEGER NOT NULL DEFAULT 0,
      last_status TEXT NOT NULL DEFAULT 'idle'
    );
    CREATE UNIQUE INDEX IF NOT EXISTS uq_telegram_commander_bot
      ON telegram_commander(bot_hash) WHERE enabled=1;`,
  },
  {
    version: 34,
    columns: [
      ['telegram_commander', 'ai_enabled', 'INTEGER NOT NULL DEFAULT 0 CHECK(ai_enabled IN (0,1))'],
    ],
    sql: `CREATE TABLE IF NOT EXISTS commander_ai_usage (
      organization_id INTEGER NOT NULL REFERENCES organizations(id),
      business_day TEXT NOT NULL,
      questions INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(organization_id,business_day)
    );`,
  },
  {
    version: 35,
    columns: [],
    sql: `CREATE TABLE IF NOT EXISTS commander_diagnostic_settings (
      organization_id INTEGER PRIMARY KEY REFERENCES organizations(id),
      enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0,1)),
      destination_hash TEXT NOT NULL DEFAULT '',
      revision INTEGER NOT NULL DEFAULT 0,
      event_cursor INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS commander_diagnostic_history (
      organization_id INTEGER NOT NULL REFERENCES organizations(id),
      event_id INTEGER NOT NULL,
      job_id INTEGER NOT NULL,
      family TEXT NOT NULL,
      business_day TEXT NOT NULL,
      claimed_at INTEGER NOT NULL,
      cause TEXT NOT NULL DEFAULT 'insufficient',
      analysis_status TEXT NOT NULL DEFAULT 'claimed',
      delivery_status TEXT NOT NULL DEFAULT 'pending',
      PRIMARY KEY(organization_id,event_id)
    );
    CREATE INDEX IF NOT EXISTS idx_commander_diagnostic_day ON commander_diagnostic_history(organization_id,business_day);
    CREATE INDEX IF NOT EXISTS idx_commander_diagnostic_recent ON commander_diagnostic_history(organization_id,job_id,family,claimed_at);
    CREATE INDEX IF NOT EXISTS idx_commander_diagnostic_age ON commander_diagnostic_history(claimed_at);`,
  },
  {
    version: 36,
    columns: [
      [
        'telegram_commander',
        'memory_enabled',
        'INTEGER NOT NULL DEFAULT 0 CHECK(memory_enabled IN (0,1))',
      ],
    ],
    sql: `CREATE TABLE IF NOT EXISTS commander_memory (
      id INTEGER PRIMARY KEY,
      organization_id INTEGER NOT NULL REFERENCES organizations(id),
      telegram_user_id TEXT NOT NULL,
      destination_hash TEXT NOT NULL,
      revision INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      traces TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_commander_memory_scope ON commander_memory(organization_id,telegram_user_id,destination_hash,revision,id DESC);
    CREATE INDEX IF NOT EXISTS idx_commander_memory_age ON commander_memory(created_at);`,
  },
  {
    version: 37,
    columns: [],
    sql: `CREATE TABLE IF NOT EXISTS commander_permission_policy (
      organization_id INTEGER PRIMARY KEY REFERENCES organizations(id),
      enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0,1)),
      grants TEXT NOT NULL DEFAULT '[]',
      destination_hash TEXT NOT NULL DEFAULT '',
      receiver_revision INTEGER NOT NULL DEFAULT 0,
      revision INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS commander_action_requests (
      id INTEGER PRIMARY KEY,
      organization_id INTEGER NOT NULL REFERENCES organizations(id),
      telegram_user_id TEXT NOT NULL,
      action TEXT NOT NULL,
      job_id INTEGER NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      destination_hash TEXT NOT NULL,
      receiver_revision INTEGER NOT NULL,
      policy_revision INTEGER NOT NULL,
      snapshot_hash TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      decided_at INTEGER,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','validated_only','rejected','expired','stale','revoked')),
      mode TEXT NOT NULL DEFAULT 'preview_only' CHECK(mode='preview_only')
    );
    CREATE INDEX IF NOT EXISTS idx_commander_requests_scope ON commander_action_requests(organization_id,telegram_user_id,status,created_at);
    CREATE INDEX IF NOT EXISTS idx_commander_requests_age ON commander_action_requests(created_at);
    CREATE TABLE IF NOT EXISTS commander_permission_audit (
      id INTEGER PRIMARY KEY,
      organization_id INTEGER NOT NULL REFERENCES organizations(id),
      admin_user_id INTEGER NOT NULL,
      enabled INTEGER NOT NULL,
      grants TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_commander_permission_audit_scope ON commander_permission_audit(organization_id,id DESC);`,
  },
  {
    version: 38,
    columns: [],
    sql: `CREATE TABLE commander_action_requests_v38 (
      id INTEGER PRIMARY KEY,
      organization_id INTEGER NOT NULL REFERENCES organizations(id),
      telegram_user_id TEXT NOT NULL,
      action TEXT NOT NULL,
      job_id INTEGER NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      destination_hash TEXT NOT NULL,
      receiver_revision INTEGER NOT NULL,
      policy_revision INTEGER NOT NULL,
      snapshot_hash TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      decided_at INTEGER,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','validated_only','executed','rejected','expired','stale','revoked')),
      mode TEXT NOT NULL DEFAULT 'preview_only' CHECK(mode IN ('preview_only','execute_once')),
      scheduled_at TEXT,
      CHECK((mode='preview_only' AND action='pausar_trabalho' AND scheduled_at IS NULL AND status!='executed')
        OR (mode='execute_once' AND action IN ('pausar_trabalho_real','adiar_trabalho','cancelar_trabalho_pendente') AND status!='validated_only'
            AND ((action='adiar_trabalho' AND scheduled_at IS NOT NULL) OR (action!='adiar_trabalho' AND scheduled_at IS NULL))))
    );
    INSERT INTO commander_action_requests_v38(id,organization_id,telegram_user_id,action,job_id,token_hash,destination_hash,receiver_revision,policy_revision,snapshot_hash,created_at,expires_at,decided_at,status,mode)
      SELECT id,organization_id,telegram_user_id,action,job_id,token_hash,destination_hash,receiver_revision,policy_revision,snapshot_hash,created_at,expires_at,decided_at,status,mode FROM commander_action_requests;
    DROP TABLE commander_action_requests;
    ALTER TABLE commander_action_requests_v38 RENAME TO commander_action_requests;
    CREATE INDEX idx_commander_requests_scope ON commander_action_requests(organization_id,telegram_user_id,status,created_at);
    CREATE INDEX idx_commander_requests_age ON commander_action_requests(created_at);`,
  },
  {
    version: 39,
    columns: [],
    sql: `CREATE TABLE IF NOT EXISTS autonomy_policies (
      organization_id INTEGER PRIMARY KEY REFERENCES organizations(id),
      enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0,1)),
      revision INTEGER NOT NULL DEFAULT 0 CHECK(revision>=0),
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS autonomy_profile_policies (
      account_id INTEGER PRIMARY KEY REFERENCES social_accounts(id) ON DELETE CASCADE,
      organization_id INTEGER NOT NULL REFERENCES organizations(id),
      owner_user_id INTEGER NOT NULL,
      browser_profile TEXT NOT NULL,
      mode TEXT NOT NULL DEFAULT 'disabled' CHECK(mode IN ('disabled','manual','supervised','full')),
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_autonomy_profile_org ON autonomy_profile_policies(organization_id,account_id);
    CREATE TABLE IF NOT EXISTS autonomy_policy_audit (
      id INTEGER PRIMARY KEY,
      organization_id INTEGER NOT NULL REFERENCES organizations(id),
      actor_user_id INTEGER NOT NULL,
      revision INTEGER NOT NULL,
      before_enabled INTEGER NOT NULL CHECK(before_enabled IN (0,1)),
      after_enabled INTEGER NOT NULL CHECK(after_enabled IN (0,1)),
      changes TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(organization_id,revision)
    );
    CREATE INDEX IF NOT EXISTS idx_autonomy_audit_org ON autonomy_policy_audit(organization_id,id DESC);
    CREATE TRIGGER IF NOT EXISTS invalidate_autonomy_profile_identity
      AFTER UPDATE OF user_id,browser_profile,organization_id,platform ON social_accounts
      WHEN OLD.user_id IS NOT NEW.user_id OR OLD.browser_profile IS NOT NEW.browser_profile
        OR OLD.organization_id IS NOT NEW.organization_id OR OLD.platform IS NOT NEW.platform
      BEGIN
        DELETE FROM autonomy_profile_policies WHERE account_id=OLD.id;
        UPDATE autonomy_policies SET revision=revision+1,updated_at=CURRENT_TIMESTAMP
          WHERE organization_id IN (OLD.organization_id,NEW.organization_id);
      END;
    CREATE TRIGGER IF NOT EXISTS autonomy_profile_added
      AFTER INSERT ON social_accounts
      BEGIN
        UPDATE autonomy_policies SET revision=revision+1,updated_at=CURRENT_TIMESTAMP WHERE organization_id=NEW.organization_id;
      END;
    CREATE TRIGGER IF NOT EXISTS autonomy_profile_removed
      AFTER DELETE ON social_accounts
      BEGIN
        DELETE FROM autonomy_profile_policies WHERE account_id=OLD.id;
        UPDATE autonomy_policies SET revision=revision+1,updated_at=CURRENT_TIMESTAMP WHERE organization_id=OLD.organization_id;
      END;
    INSERT OR IGNORE INTO autonomy_policies(organization_id) SELECT id FROM organizations;
    CREATE TRIGGER IF NOT EXISTS autonomy_organization_added
      AFTER INSERT ON organizations
      BEGIN
        INSERT OR IGNORE INTO autonomy_policies(organization_id) VALUES(NEW.id);
      END;`,
  },
  {
    version: 40,
    columns: [
      [
        'autonomy_policies',
        'central_managed',
        'INTEGER NOT NULL DEFAULT 0 CHECK(central_managed IN (0,1))',
      ],
    ],
    sql: `CREATE TRIGGER IF NOT EXISTS autonomy_managed_no_fallback
      BEFORE UPDATE OF central_managed ON autonomy_policies
      WHEN OLD.central_managed=1 AND NEW.central_managed!=1
      BEGIN SELECT RAISE(ABORT,'Central autonomy cannot fall back to legacy mode'); END;
    CREATE TRIGGER IF NOT EXISTS autonomy_managed_revision
      AFTER UPDATE OF central_managed ON autonomy_policies
      WHEN OLD.central_managed!=NEW.central_managed
      BEGIN UPDATE autonomy_policies SET revision=revision+1,updated_at=CURRENT_TIMESTAMP WHERE organization_id=NEW.organization_id; END;`,
  },
  {
    version: 41,
    columns: [],
    sql: `CREATE TABLE IF NOT EXISTS central_execution_commands (
      id INTEGER PRIMARY KEY,
      command_uid TEXT NOT NULL UNIQUE,
      organization_id INTEGER NOT NULL REFERENCES organizations(id),
      social_account_id INTEGER NOT NULL REFERENCES social_accounts(id) ON DELETE CASCADE,
      publication_job_id INTEGER NOT NULL REFERENCES publication_jobs(id) ON DELETE CASCADE,
      authorized_instance_id TEXT NOT NULL,
      authorized_session_id TEXT NOT NULL,
      authorized_user_id INTEGER NOT NULL REFERENCES users(id),
      policy_revision INTEGER NOT NULL,
      autonomy_mode TEXT NOT NULL CHECK(autonomy_mode IN ('manual','supervised','full')),
      auto_publish INTEGER NOT NULL CHECK(auto_publish IN (0,1)),
      trigger_source TEXT NOT NULL DEFAULT 'orchestrator' CHECK(trigger_source IN ('orchestrator','manual_operator')),
      reservation_token TEXT NOT NULL UNIQUE,
      delivery_state TEXT NOT NULL DEFAULT 'issued' CHECK(delivery_state IN ('issued','delivered','acknowledged','started','completed','expired','revoked','rejected')),
      ack_state TEXT NOT NULL DEFAULT 'pending' CHECK(ack_state IN ('pending','acknowledged','rejected')),
      delivery_attempts INTEGER NOT NULL DEFAULT 0,
      expires_at TEXT NOT NULL,
      delivered_at TEXT,
      acknowledged_at TEXT,
      started_at TEXT,
      completed_at TEXT,
      execution_tab_id INTEGER,
      execution_document TEXT NOT NULL DEFAULT '',
      execution_document_id TEXT NOT NULL DEFAULT '',
      decision_reason TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_central_cmd_active_job
      ON central_execution_commands(publication_job_id)
      WHERE delivery_state IN ('issued','delivered','acknowledged','started');
    CREATE UNIQUE INDEX IF NOT EXISTS idx_central_cmd_active_account
      ON central_execution_commands(organization_id,social_account_id)
      WHERE delivery_state IN ('issued','delivered','acknowledged','started');
    CREATE UNIQUE INDEX IF NOT EXISTS idx_central_cmd_active_instance
      ON central_execution_commands(organization_id,authorized_instance_id)
      WHERE delivery_state IN ('issued','delivered','acknowledged','started');
    CREATE INDEX IF NOT EXISTS idx_central_cmd_org_account
      ON central_execution_commands(organization_id,social_account_id,id DESC);
    CREATE INDEX IF NOT EXISTS idx_central_cmd_job
      ON central_execution_commands(organization_id,publication_job_id,id DESC);
    CREATE INDEX IF NOT EXISTS idx_central_cmd_expires
      ON central_execution_commands(delivery_state,expires_at);
    CREATE TABLE IF NOT EXISTS central_orchestrator_decisions (
      id INTEGER PRIMARY KEY,
      organization_id INTEGER NOT NULL REFERENCES organizations(id),
      social_account_id INTEGER,
      publication_job_id INTEGER,
      command_uid TEXT NOT NULL DEFAULT '',
      decision TEXT NOT NULL,
      reason TEXT NOT NULL,
      policy_revision INTEGER,
      autonomy_mode TEXT NOT NULL DEFAULT '',
      details TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_central_decisions_org_time
      ON central_orchestrator_decisions(organization_id,id DESC);
    CREATE INDEX IF NOT EXISTS idx_central_decisions_account
      ON central_orchestrator_decisions(organization_id,social_account_id,id DESC);
    CREATE TABLE IF NOT EXISTS central_executor_presence (
      organization_id INTEGER NOT NULL REFERENCES organizations(id),
      account_id INTEGER NOT NULL REFERENCES social_accounts(id) ON DELETE CASCADE,
      instance_id TEXT NOT NULL,
      session_id TEXT NOT NULL DEFAULT '',
      user_id INTEGER,
      protocol INTEGER NOT NULL CHECK(protocol IN (1,2,3)),
      received_revision INTEGER,
      applied_revision INTEGER,
      applied_running INTEGER,
      local_pause TEXT NOT NULL DEFAULT 'none',
      facebook_ready INTEGER,
      facebook_reason TEXT NOT NULL DEFAULT '',
      last_error TEXT NOT NULL DEFAULT '',
      observed_at INTEGER NOT NULL,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (organization_id,account_id)
    );
    CREATE INDEX IF NOT EXISTS idx_central_presence_org_obs
      ON central_executor_presence(organization_id,observed_at DESC);`,
  },
  {
    version: 42,
    columns: [
      ['marketplace_groups', 'member_count_raw', "TEXT NOT NULL DEFAULT ''"],
      [
        'marketplace_groups',
        'member_count_approximate',
        'INTEGER NOT NULL DEFAULT 0 CHECK(member_count_approximate IN (0,1))',
      ],
      ['marketplace_groups', 'category', "TEXT NOT NULL DEFAULT ''"],
      [
        'marketplace_groups',
        'availability_status',
        "TEXT NOT NULL DEFAULT 'unknown' CHECK(availability_status IN ('available','unavailable','restricted','unknown'))",
      ],
      ['marketplace_groups', 'last_collected_at', 'TEXT'],
      ['marketplace_groups', 'confirmed_publications_count', 'INTEGER NOT NULL DEFAULT 0'],
    ],
    sql: `CREATE TABLE IF NOT EXISTS marketplace_group_member_history (
      id INTEGER PRIMARY KEY,
      organization_id INTEGER NOT NULL REFERENCES organizations(id),
      group_id INTEGER NOT NULL REFERENCES marketplace_groups(id) ON DELETE CASCADE,
      social_account_id INTEGER REFERENCES social_accounts(id) ON DELETE SET NULL,
      member_count INTEGER NOT NULL CHECK(member_count >= 0),
      member_count_raw TEXT NOT NULL DEFAULT '',
      is_approximate INTEGER NOT NULL DEFAULT 0 CHECK(is_approximate IN (0,1)),
      privacy TEXT NOT NULL DEFAULT '',
      availability_status TEXT NOT NULL DEFAULT 'available' CHECK(availability_status IN ('available','unavailable','restricted','unknown')),
      collected_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_group_member_history_group_time
      ON marketplace_group_member_history(organization_id,group_id,collected_at DESC,id DESC);
    CREATE INDEX IF NOT EXISTS idx_group_member_history_org_time
      ON marketplace_group_member_history(organization_id,collected_at DESC);
    CREATE TABLE IF NOT EXISTS marketplace_group_profiles (
      organization_id INTEGER NOT NULL REFERENCES organizations(id),
      group_id INTEGER NOT NULL REFERENCES marketplace_groups(id) ON DELETE CASCADE,
      social_account_id INTEGER NOT NULL REFERENCES social_accounts(id) ON DELETE CASCADE,
      availability_status TEXT NOT NULL DEFAULT 'available' CHECK(availability_status IN ('available','unavailable','restricted','unknown')),
      last_seen_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      last_collected_at TEXT,
      last_member_count INTEGER,
      last_member_count_raw TEXT NOT NULL DEFAULT '',
      last_is_approximate INTEGER NOT NULL DEFAULT 0 CHECK(last_is_approximate IN (0,1)),
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (organization_id,group_id,social_account_id)
    );
    CREATE INDEX IF NOT EXISTS idx_group_profiles_account
      ON marketplace_group_profiles(organization_id,social_account_id,availability_status);
    CREATE TABLE IF NOT EXISTS marketplace_group_publications (
      id INTEGER PRIMARY KEY,
      organization_id INTEGER NOT NULL REFERENCES organizations(id),
      group_id INTEGER NOT NULL REFERENCES marketplace_groups(id) ON DELETE CASCADE,
      publication_job_id INTEGER NOT NULL REFERENCES publication_jobs(id) ON DELETE CASCADE,
      vehicle_id INTEGER NOT NULL REFERENCES vehicles(id) ON DELETE CASCADE,
      social_account_id INTEGER REFERENCES social_accounts(id) ON DELETE SET NULL,
      confirmed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(organization_id,group_id,publication_job_id)
    );
    CREATE INDEX IF NOT EXISTS idx_group_publications_group
      ON marketplace_group_publications(organization_id,group_id,confirmed_at DESC);
    CREATE INDEX IF NOT EXISTS idx_group_publications_org_time
      ON marketplace_group_publications(organization_id,confirmed_at DESC);`,
  },
  {
    version: 43,
    columns: [],
    sql: `CREATE TABLE IF NOT EXISTS campaign_settings (
      organization_id INTEGER PRIMARY KEY REFERENCES organizations(id),
      default_strategy TEXT NOT NULL DEFAULT 'balanced_rotation' CHECK(default_strategy IN ('balanced_rotation','top_ranked','round_robin')),
      max_groups_per_job INTEGER NOT NULL DEFAULT 20 CHECK(max_groups_per_job >= 1 AND max_groups_per_job <= 20),
      weight_members INTEGER NOT NULL DEFAULT 60 CHECK(weight_members >= 0 AND weight_members <= 100),
      weight_relevance INTEGER NOT NULL DEFAULT 20 CHECK(weight_relevance >= 0 AND weight_relevance <= 100),
      weight_history INTEGER NOT NULL DEFAULT 10 CHECK(weight_history >= 0 AND weight_history <= 100),
      weight_freshness INTEGER NOT NULL DEFAULT 10 CHECK(weight_freshness >= 0 AND weight_freshness <= 100),
      rotation_cooldown_hours INTEGER NOT NULL DEFAULT 24 CHECK(rotation_cooldown_hours >= 0 AND rotation_cooldown_hours <= 720),
      updated_by INTEGER REFERENCES users(id),
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS campaigns (
      id INTEGER PRIMARY KEY,
      organization_id INTEGER NOT NULL REFERENCES organizations(id),
      name TEXT NOT NULL DEFAULT '',
      trigger_source TEXT NOT NULL DEFAULT 'immediate_publish' CHECK(trigger_source IN ('immediate_publish','campaign_center','api')),
      idempotency_key TEXT NOT NULL,
      request_fingerprint TEXT NOT NULL DEFAULT '',
      strategy TEXT NOT NULL DEFAULT 'balanced_rotation' CHECK(strategy IN ('balanced_rotation','top_ranked','round_robin')),
      max_groups_per_job INTEGER NOT NULL DEFAULT 20 CHECK(max_groups_per_job >= 1 AND max_groups_per_job <= 20),
      weights_json TEXT NOT NULL DEFAULT '{}',
      selected_account_ids_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','completed','partial','blocked','canceled')),
      round_number INTEGER NOT NULL DEFAULT 1 CHECK(round_number >= 1),
      total_vehicles_evaluated INTEGER NOT NULL DEFAULT 0,
      total_pairs_evaluated INTEGER NOT NULL DEFAULT 0,
      jobs_created INTEGER NOT NULL DEFAULT 0,
      jobs_expedited INTEGER NOT NULL DEFAULT 0,
      jobs_skipped INTEGER NOT NULL DEFAULT 0,
      total_assigned_groups INTEGER NOT NULL DEFAULT 0,
      gross_potential_members INTEGER NOT NULL DEFAULT 0,
      has_approximate_members INTEGER NOT NULL DEFAULT 0 CHECK(has_approximate_members IN (0,1)),
      unknown_member_groups_count INTEGER NOT NULL DEFAULT 0,
      created_by INTEGER REFERENCES users(id),
      started_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      completed_at TEXT,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(organization_id, idempotency_key)
    );
    CREATE INDEX IF NOT EXISTS idx_campaigns_org_created
      ON campaigns(organization_id, id DESC);
    CREATE INDEX IF NOT EXISTS idx_campaigns_org_fingerprint
      ON campaigns(organization_id, request_fingerprint, started_at DESC);
    CREATE TABLE IF NOT EXISTS campaign_rounds (
      id INTEGER PRIMARY KEY,
      organization_id INTEGER NOT NULL REFERENCES organizations(id),
      campaign_id INTEGER NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
      round_number INTEGER NOT NULL DEFAULT 1 CHECK(round_number >= 1),
      strategy TEXT NOT NULL DEFAULT 'balanced_rotation',
      assigned_jobs_count INTEGER NOT NULL DEFAULT 0,
      assigned_groups_count INTEGER NOT NULL DEFAULT 0,
      gross_potential_members INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(organization_id, campaign_id, round_number)
    );
    CREATE INDEX IF NOT EXISTS idx_campaign_rounds_org_round
      ON campaign_rounds(organization_id, round_number DESC, id DESC);
    CREATE TABLE IF NOT EXISTS campaign_jobs (
      id INTEGER PRIMARY KEY,
      organization_id INTEGER NOT NULL REFERENCES organizations(id),
      campaign_id INTEGER NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
      round_id INTEGER REFERENCES campaign_rounds(id) ON DELETE SET NULL,
      publication_job_id INTEGER REFERENCES publication_jobs(id) ON DELETE SET NULL,
      vehicle_id INTEGER NOT NULL REFERENCES vehicles(id) ON DELETE CASCADE,
      social_account_id INTEGER NOT NULL REFERENCES social_accounts(id) ON DELETE CASCADE,
      disposition TEXT NOT NULL CHECK(disposition IN ('created','expedited','skipped')),
      block_reason TEXT NOT NULL DEFAULT '',
      block_message TEXT NOT NULL DEFAULT '',
      requested_groups_count INTEGER NOT NULL DEFAULT 20,
      assigned_groups_count INTEGER NOT NULL DEFAULT 0,
      gross_potential_members INTEGER NOT NULL DEFAULT 0,
      has_approximate_members INTEGER NOT NULL DEFAULT 0 CHECK(has_approximate_members IN (0,1)),
      unknown_member_groups_count INTEGER NOT NULL DEFAULT 0,
      rotation_slot INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(organization_id, campaign_id, vehicle_id, social_account_id)
    );
    CREATE INDEX IF NOT EXISTS idx_campaign_jobs_campaign
      ON campaign_jobs(organization_id, campaign_id, social_account_id);
    CREATE INDEX IF NOT EXISTS idx_campaign_jobs_pub_job
      ON campaign_jobs(organization_id, publication_job_id);
    CREATE TABLE IF NOT EXISTS campaign_job_group_assignments (
      id INTEGER PRIMARY KEY,
      organization_id INTEGER NOT NULL REFERENCES organizations(id),
      campaign_id INTEGER NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
      round_id INTEGER REFERENCES campaign_rounds(id) ON DELETE SET NULL,
      publication_job_id INTEGER NOT NULL REFERENCES publication_jobs(id) ON DELETE CASCADE,
      social_account_id INTEGER NOT NULL REFERENCES social_accounts(id) ON DELETE CASCADE,
      group_id INTEGER NOT NULL REFERENCES marketplace_groups(id) ON DELETE CASCADE,
      group_key TEXT NOT NULL DEFAULT '',
      group_name TEXT NOT NULL DEFAULT '',
      group_url TEXT NOT NULL DEFAULT '',
      target_value TEXT NOT NULL DEFAULT '',
      rank_position INTEGER NOT NULL DEFAULT 1,
      score REAL NOT NULL DEFAULT 0,
      score_members REAL NOT NULL DEFAULT 0,
      score_relevance REAL NOT NULL DEFAULT 0,
      score_history REAL NOT NULL DEFAULT 0,
      score_freshness REAL NOT NULL DEFAULT 0,
      member_count INTEGER,
      member_count_approximate INTEGER NOT NULL DEFAULT 0 CHECK(member_count_approximate IN (0,1)),
      rotation_bucket INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'assigned' CHECK(status IN ('assigned','reserved','published','released','canceled','failed')),
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(organization_id, publication_job_id, group_id)
    );
    CREATE INDEX IF NOT EXISTS idx_campaign_assign_job
      ON campaign_job_group_assignments(organization_id, publication_job_id, rank_position);
    CREATE INDEX IF NOT EXISTS idx_campaign_assign_group_recent
      ON campaign_job_group_assignments(organization_id, group_id, created_at DESC, id DESC);
    CREATE TABLE IF NOT EXISTS campaign_group_reservations (
      id INTEGER PRIMARY KEY,
      organization_id INTEGER NOT NULL REFERENCES organizations(id),
      group_id INTEGER NOT NULL REFERENCES marketplace_groups(id) ON DELETE CASCADE,
      group_key TEXT NOT NULL DEFAULT '',
      campaign_id INTEGER REFERENCES campaigns(id) ON DELETE SET NULL,
      publication_job_id INTEGER NOT NULL REFERENCES publication_jobs(id) ON DELETE CASCADE,
      social_account_id INTEGER NOT NULL REFERENCES social_accounts(id) ON DELETE CASCADE,
      lease_token TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','released','completed','expired','fenced')),
      reserved_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      expires_at TEXT NOT NULL,
      released_at TEXT,
      release_reason TEXT NOT NULL DEFAULT ''
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_campaign_group_res_active_unique
      ON campaign_group_reservations(organization_id, group_id)
      WHERE status = 'active';
    CREATE INDEX IF NOT EXISTS idx_campaign_res_job
      ON campaign_group_reservations(organization_id, publication_job_id, status);
    CREATE INDEX IF NOT EXISTS idx_campaign_res_expires
      ON campaign_group_reservations(status, expires_at);`,
  },
  {
    version: 44,
    columns: [
      ['central_executor_presence', 'extension_version', "TEXT NOT NULL DEFAULT ''"],
      ['central_executor_presence', 'selector_config_version', "TEXT NOT NULL DEFAULT ''"],
      ['central_executor_presence', 'last_validation_status', "TEXT NOT NULL DEFAULT ''"],
      ['central_executor_presence', 'last_validation_at', 'TEXT'],
      ['central_executor_presence', 'last_validation_selector_version', "TEXT NOT NULL DEFAULT ''"],
      ['central_executor_presence', 'last_validation_summary', "TEXT NOT NULL DEFAULT ''"],
      ['social_accounts', 'automation_pause_source', "TEXT NOT NULL DEFAULT ''"],
      ['social_accounts', 'automation_pause_selector_version', "TEXT NOT NULL DEFAULT ''"],
      ['publication_jobs', 'execution_stage', "TEXT NOT NULL DEFAULT ''"],
      ['publication_jobs', 'execution_stage_updated_at', 'TEXT'],
      ['publication_jobs', 'last_heartbeat_at', 'TEXT'],
      ['publication_jobs', 'selector_config_version', "TEXT NOT NULL DEFAULT ''"],
      ['publication_jobs', 'recovery_state', "TEXT NOT NULL DEFAULT ''"],
      ['publication_jobs', 'recovery_attempts', 'INTEGER NOT NULL DEFAULT 0'],
      ['publication_jobs', 'last_recovery_at', 'TEXT'],
      ['publication_jobs', 'last_recovery_selector_version', "TEXT NOT NULL DEFAULT ''"],
      ['central_execution_commands', 'command_purpose', "TEXT NOT NULL DEFAULT 'publish'"],
      ['central_execution_commands', 'selector_config_version', "TEXT NOT NULL DEFAULT ''"],
      ['central_execution_commands', 'stage', "TEXT NOT NULL DEFAULT ''"],
      ['central_execution_commands', 'stage_updated_at', 'TEXT'],
      ['central_execution_commands', 'max_execution_deadline_at', 'TEXT'],
      ['central_execution_commands', 'last_heartbeat_at', 'TEXT'],
    ],
    sql: `CREATE TABLE IF NOT EXISTS selector_recovery_validations (
      id INTEGER PRIMARY KEY,
      organization_id INTEGER NOT NULL REFERENCES organizations(id),
      social_account_id INTEGER NOT NULL REFERENCES social_accounts(id) ON DELETE CASCADE,
      publication_job_id INTEGER REFERENCES publication_jobs(id) ON DELETE SET NULL,
      command_uid TEXT NOT NULL DEFAULT '',
      previous_selector_version TEXT NOT NULL DEFAULT '',
      loaded_selector_version TEXT NOT NULL DEFAULT '',
      extension_version TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL CHECK(status IN ('pending','passed','failed','aborted')),
      fields_confirmed INTEGER NOT NULL DEFAULT 0,
      fields_total INTEGER NOT NULL DEFAULT 0,
      location_ok INTEGER NOT NULL DEFAULT 0 CHECK(location_ok IN (0,1)),
      options_ok INTEGER NOT NULL DEFAULT 0 CHECK(options_ok IN (0,1)),
      dependencies_ok INTEGER NOT NULL DEFAULT 0 CHECK(dependencies_ok IN (0,1)),
      photos_ok INTEGER NOT NULL DEFAULT 0 CHECK(photos_ok IN (0,1)),
      native_form_valid INTEGER NOT NULL DEFAULT 0 CHECK(native_form_valid IN (0,1)),
      groups_stage_recognized INTEGER NOT NULL DEFAULT 0 CHECK(groups_stage_recognized IN (0,1)),
      missing_fields TEXT NOT NULL DEFAULT '[]',
      failure_reason TEXT NOT NULL DEFAULT '',
      evidence_json TEXT NOT NULL DEFAULT '{}',
      started_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      completed_at TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_selector_recovery_val_account
      ON selector_recovery_validations(organization_id, social_account_id, id DESC);
    CREATE INDEX IF NOT EXISTS idx_selector_recovery_val_job
      ON selector_recovery_validations(organization_id, publication_job_id, id DESC);
    CREATE INDEX IF NOT EXISTS idx_selector_recovery_val_command
      ON selector_recovery_validations(command_uid);`,
  },
  {
    version: 45,
    columns: [
      ['central_executor_presence', 'execution_engine_version', "TEXT NOT NULL DEFAULT ''"],
      ['central_executor_presence', 'evidence_contract_version', "TEXT NOT NULL DEFAULT ''"],
      ['central_executor_presence', 'build_commit', "TEXT NOT NULL DEFAULT ''"],
      ['central_executor_presence', 'build_fingerprint', "TEXT NOT NULL DEFAULT ''"],
      ['central_executor_presence', 'component_hashes_json', "TEXT NOT NULL DEFAULT '{}'"],
      ['central_execution_commands', 'execution_engine_version', "TEXT NOT NULL DEFAULT ''"],
      ['central_execution_commands', 'evidence_contract_version', "TEXT NOT NULL DEFAULT ''"],
      ['central_execution_commands', 'build_commit', "TEXT NOT NULL DEFAULT ''"],
      ['central_execution_commands', 'build_fingerprint', "TEXT NOT NULL DEFAULT ''"],
      ['selector_recovery_validations', 'execution_engine_version', "TEXT NOT NULL DEFAULT ''"],
      ['selector_recovery_validations', 'evidence_contract_version', "TEXT NOT NULL DEFAULT ''"],
      ['selector_recovery_validations', 'build_fingerprint', "TEXT NOT NULL DEFAULT ''"],
      ['selector_recovery_validations', 'budget_key', "TEXT NOT NULL DEFAULT ''"],
      ['selector_recovery_validations', 'failure_domain', "TEXT NOT NULL DEFAULT ''"],
      ['publication_jobs', 'execution_engine_version', "TEXT NOT NULL DEFAULT ''"],
      ['publication_jobs', 'evidence_contract_version', "TEXT NOT NULL DEFAULT ''"],
      ['publication_jobs', 'build_fingerprint', "TEXT NOT NULL DEFAULT ''"],
      ['operational_incidents', 'category', "TEXT NOT NULL DEFAULT ''"],
      ['operational_incidents', 'component', "TEXT NOT NULL DEFAULT ''"],
      ['operational_incidents', 'build_fingerprint', "TEXT NOT NULL DEFAULT ''"],
      ['operational_incidents', 'recoverable', 'INTEGER NOT NULL DEFAULT 1'],
      ['operational_incidents', 'correlation_key', "TEXT NOT NULL DEFAULT ''"],
      ['operational_incidents', 'resolution_reason', "TEXT NOT NULL DEFAULT ''"],
    ],
    sql: `CREATE INDEX IF NOT EXISTS idx_selector_recovery_val_budget
      ON selector_recovery_validations(organization_id, social_account_id, budget_key, id DESC);
    CREATE INDEX IF NOT EXISTS idx_operational_incidents_correlation
      ON operational_incidents(organization_id, correlation_key);`,
  },
  {
    version: 46,
    columns: [],
    sql: `CREATE TABLE IF NOT EXISTS channel_publications (
      id INTEGER PRIMARY KEY,
      organization_id INTEGER NOT NULL REFERENCES organizations(id),
      vehicle_id INTEGER REFERENCES vehicles(id) ON DELETE SET NULL,
      provider TEXT NOT NULL CHECK(provider IN ('facebook_page','instagram','telegram')),
      destination TEXT NOT NULL,
      authorized_by INTEGER NOT NULL REFERENCES users(id),
      snapshot_hash TEXT NOT NULL,
      scheduled_at INTEGER NOT NULL,
      workflow_version INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'scheduled' CHECK(status IN ('scheduled','preparing','sending','confirming','confirmed','review','failed','canceled')),
      media TEXT NOT NULL DEFAULT '[]', container TEXT NOT NULL DEFAULT '',
      remote_id TEXT NOT NULL DEFAULT '', permalink TEXT NOT NULL DEFAULT '',
      next_at INTEGER NOT NULL, heartbeat INTEGER, owner TEXT NOT NULL DEFAULT '',
      attempts INTEGER NOT NULL DEFAULT 0, reason TEXT NOT NULL DEFAULT '',
      sent_at INTEGER, updated_at INTEGER NOT NULL, created_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS channel_unique_target ON channel_publications(organization_id,provider,destination,vehicle_id)
      WHERE status NOT IN ('canceled','failed');
    CREATE INDEX IF NOT EXISTS channel_due ON channel_publications(organization_id,provider,status,next_at);
    CREATE TABLE IF NOT EXISTS publication_webhooks (
      id INTEGER PRIMARY KEY, event_id TEXT NOT NULL UNIQUE, organization_id INTEGER NOT NULL REFERENCES organizations(id),
      endpoint_hash TEXT NOT NULL, provider TEXT NOT NULL, publication_id INTEGER NOT NULL, event TEXT NOT NULL,
      created_at INTEGER NOT NULL, next_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, delivered_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS webhook_due ON publication_webhooks(organization_id,endpoint_hash,next_at) WHERE delivered_at IS NULL;
    CREATE TABLE IF NOT EXISTS channel_meta_credentials (
      organization_id INTEGER PRIMARY KEY REFERENCES organizations(id),
      source_hash TEXT NOT NULL, encrypted_token TEXT NOT NULL, expires_at INTEGER NOT NULL
    );`,
  },
  {
    version: 47,
    columns: [
      [
        'campaigns',
        'unmetered_immediate',
        'INTEGER NOT NULL DEFAULT 0 CHECK(unmetered_immediate IN (0,1))',
      ],
    ],
    sql: `CREATE INDEX IF NOT EXISTS idx_campaign_unmetered_active
      ON campaigns(organization_id,unmetered_immediate,status,id DESC);`,
  },
]

function ensureColumn(db: DatabaseSync, table: string, column: string, definition: string) {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
  if (!columns.some((item) => item.name === column))
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`)
}

export function applyMigrations(db: DatabaseSync) {
  const migrationTableColumns = db.prepare('PRAGMA table_info(schema_migrations)').all() as Array<{
    name: string
  }>
  if (!migrationTableColumns.some((item) => item.name === 'checksum')) {
    db.exec('BEGIN')
    try {
      db.exec("ALTER TABLE schema_migrations ADD COLUMN checksum TEXT NOT NULL DEFAULT ''")
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  const appliedMigrations = db
    .prepare('SELECT version,checksum FROM schema_migrations ORDER BY version')
    .all() as Array<{ version: number; checksum: string }>
  const appliedByVersion = new Map(
    appliedMigrations.map((migration) => [migration.version, migration]),
  )
  for (const applied of appliedMigrations) {
    if (!migrations.some((migration) => migration.version === applied.version)) {
      throw new Error(
        `O banco foi atualizado para uma versão de schema não suportada: ${applied.version}.`,
      )
    }
  }
  for (const migration of migrations) {
    const checksum = createHash('sha256')
      .update(JSON.stringify({ columns: migration.columns, sql: migration.sql }))
      .digest('hex')
    const applied = appliedByVersion.get(migration.version)
    if (applied?.checksum && applied.checksum !== checksum) {
      throw new Error(
        `Checksum incompatível para a migration ${migration.version}. Restaure o backup antes de continuar.`,
      )
    }
    if (applied?.checksum === checksum) continue
    db.exec('BEGIN')
    try {
      for (const [table, column, definition] of migration.columns)
        ensureColumn(db, table, column, definition)
      db.exec(migration.sql)
      if (applied)
        db.prepare('UPDATE schema_migrations SET checksum=? WHERE version=?').run(
          checksum,
          migration.version,
        )
      else
        db.prepare('INSERT INTO schema_migrations (version,checksum) VALUES (?,?)').run(
          migration.version,
          checksum,
        )
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
}
