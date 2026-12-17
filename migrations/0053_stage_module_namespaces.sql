-- phase: expand
-- These keys name versioned modules, not accounts. Never reassign an existing import path.
CREATE TABLE stage_module_namespaces (
    namespace text COLLATE "C" PRIMARY KEY,
    owner_subject text COLLATE "C",
    CHECK (namespace <> '')
);
-- Preserve every legacy path. Where historical versions disagree, the path is read-only.
INSERT INTO stage_module_namespaces (namespace, owner_subject)
    SELECT owner_username, CASE WHEN count(DISTINCT owner_subject) = 1 THEN min(owner_subject) END
    FROM stage_modules GROUP BY owner_username;
CREATE INDEX stage_module_namespace_owner ON stage_module_namespaces(owner_subject, namespace);

-- Serialize a subject's first publication and simultaneous version writes without a distributed lock.
CREATE TABLE stage_module_publishers (owner_subject text COLLATE "C" PRIMARY KEY);
