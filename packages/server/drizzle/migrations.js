import journal from './meta/_journal.json';
import m0000 from './0000_young_frank_castle.sql';
import m0001 from './0001_overconfident_longshot.sql';
import m0002 from './0002_clumsy_glorian.sql';
import m0003 from './0003_living_rhino.sql';
import m0004 from './0004_pink_overlord.sql';
import m0005 from './0005_add_auth_key.sql';
import m0006 from './0006_drop_token.sql';
import m0007 from './0007_signing_key_set.sql';
import m0008 from './0008_named_caches.sql';
import m0009 from './0009_narinfo_deletion_cache.sql';
import m0010 from './0010_retention_policy.sql';
import m0011 from './0011_verification_cursor.sql';
import m0012 from './0012_pending_upload_cache.sql';
import m0013 from './0013_oidc_trust.sql';
import m0014 from './0014_pending_upload_verdict.sql';
import m0015 from './0015_blob_ref_generation.sql';
import m0016 from './0016_narinfo_drop_compressed.sql';
import m0017 from './0017_drop_orphan_blob_deletion.sql';
import m0018 from './0018_tenant_identity.sql';
import m0019 from './0019_wet_frank_castle.sql';
import m0020 from './0020_large_lorna_dane.sql';
import m0021 from './0021_refresh_tokens.sql';
import m0022 from './0022_maintenance_indexes.sql';
import m0023 from './0023_more_expiry_indexes.sql';
import m0024 from './0024_pending_upload_session.sql';
import m0025 from './0025_drop_pending_upload_expected_size.sql';
import m0026 from './0026_pending_upload_claimed_at.sql';
import m0027 from './0027_grace_policy.sql';
import m0028 from './0028_retention_grace.sql';
import m0029 from './0029_pending_upload_grace_decision.sql';
import m0030 from './0030_reuse_views.sql';
import m0031 from './0031_retention_root_expiry_index.sql';
import m0032 from './0032_careful_chameleon.sql';
import m0033 from './0033_pending_upload_attach_root.sql';
import m0034 from './0034_gc_scan_collect_phase.sql';
import m0035 from './0035_chunky_unicorn.sql';
import m0036 from './0036_retention_policy_identity.sql';
import m0037 from './0037_wakeful_longshot.sql';
import m0038 from './0038_pending_staging_indexes.sql';
import m0039 from './0039_refresh_token_families.sql';
import m0040 from './0040_dusty_tombstone.sql';
import m0041 from './0041_pending_upload_recorded_verdict.sql';
import m0042 from './0042_cache_access_expand.sql';
import m0043 from './0043_cache_access_backfill.sql';
import m0044 from './0044_cache_incarnation_expand.sql';
import m0045 from './0045_cache_grant_root_binding.sql';
import m0046 from './0046_cache_retention_expand.sql';
import m0047 from './0047_cache_retention_empty_rule_set.sql';
import m0048 from './0048_cache_retention_migration_state.sql';
import m0049 from './0049_cache_retention_migration_rules.sql';
import m0050 from './0050_cache_registration_reconcile.sql';
import m0051 from './0051_cache_identity_contract_assertions.sql';
import m0052 from './0052_cache_identity_contract.sql';
import m0053 from './0053_cache_identity_triggers.sql';
import m0054 from './0054_gc_write_barrier.sql';
import m0055 from './0055_gc_revision_removal.sql';
import m0056 from './0056_managed_cache_retirement.sql';
import m0057 from './0057_cache_listing_projection.sql';
import m0058 from './0058_managed_retirement_blocker_indexes.sql';
import m0059 from './0059_managed_retirement_wake.sql';
import m0060 from './0060_managed_retirement_recheck.sql';
import m0061 from './0061_attestation_inheritance_queue.sql';
import m0062 from './0062_pending_upload_settle_retry.sql';
import m0063 from './0063_refresh_successor_recovery.sql';
import m0064 from './0064_attestation-bundle-pages.sql';
import m0065 from './0065_attestation-inheritance-cursor.sql';
import m0066 from './0066_publication_recovery.sql';
import m0067 from './0067_refresh_session_authority.sql';
import m0068 from './0068_protected_inheritance.sql';
import m0069 from './0069_retry_limits.sql';
import m0070 from './0070_cache_creation_defaults.sql';
import m0071 from './0071_cache_close.sql';
import m0072 from './0072_staging_cleanup.sql';
import m0073 from './0073_refresh_family_owner.sql';
import m0074 from './0074_subject_nonces.sql';
import m0075 from './0075_pending_upload_blob_declaration.sql';
import m0076 from './0076_pending_upload_promotion.sql';
import m0077 from './0077_publication_operation.sql';
import m0078 from './0078_gc_inputs.sql';
import m0079 from './0079_publication_operation_deadline_id.sql';
import m0080 from './0080_replacement_charge_cleanup.sql';
import m0081 from './0081_pending_upload_commit_released.sql';
import m0082 from './0082_cache_purge_retry.sql';
import m0083 from './0083_cache_purge_priority.sql';
import m0084 from './0084_root_incarnations.sql';
import m0085 from './0085_root_target_counts.sql';
import m0086 from './0086_root_target_path_index.sql';
import m0087 from './0087_backfill_unpublishable_narinfo.sql';
import m0088 from './0088_narinfo_build_inputs.sql';
import m0089 from './0089_plan_archive_identity.sql';
import m0090 from './0090_access_keys.sql';
import m0091 from './0091_inheritance_deferrals.sql';
import m0092 from './0092_cache_idle_close.sql';
import m0093 from './0093_webhook_access_keys.sql';
import m0094 from './0094_github_webhook_deliveries.sql';
import m0095 from './0095_prune_write_indexes.sql';
import m0096 from './0096_trim_grace_and_signature_indexes.sql';
import m0097 from './0097_narinfo_has_attestations.sql';

export default {
	journal,
	migrations: {
		m0000,
		m0001,
		m0002,
		m0003,
		m0004,
		m0005,
		m0006,
		m0007,
		m0008,
		m0009,
		m0010,
		m0011,
		m0012,
		m0013,
		m0014,
		m0015,
		m0016,
		m0017,
		m0018,
		m0019,
		m0020,
		m0021,
		m0022,
		m0023,
		m0024,
		m0025,
		m0026,
		m0027,
		m0028,
		m0029,
		m0030,
		m0031,
		m0032,
		m0033,
		m0034,
		m0035,
		m0036,
		m0037,
		m0038,
		m0039,
		m0040,
		m0041,
		m0042,
		m0043,
		m0044,
		m0045,
		m0046,
		m0047,
		m0048,
		m0049,
		m0050,
		m0051,
		m0052,
		m0053,
		m0054,
		m0055,
		m0056,
		m0057,
		m0058,
		m0059,
		m0060,
		m0061,
		m0062,
		m0063,
		m0064,
		m0065,
		m0066,
		m0067,
		m0068,
		m0069,
		m0070,
		m0071,
		m0072,
		m0073,
		m0074,
		m0075,
		m0076,
		m0077,
		m0078,
		m0079,
		m0080,
		m0081,
		m0082,
		m0083,
		m0084,
		m0085,
		m0086,
		m0087,
		m0088,
		m0089,
		m0090,
		m0091,
		m0092,
		m0093,
		m0094,
		m0095,
		m0096,
		m0097
	}
};
