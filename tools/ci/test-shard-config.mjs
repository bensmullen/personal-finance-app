export const shardCounts = Object.freeze({ unit: 6, e2e: 8 });

export const shardJobs = kind => Array.from({ length: shardCounts[kind] },
  (_, index) => `${kind} (shard ${index + 1}/${shardCounts[kind]})`);

export const shardArtifact = (kind, index, sha) => `${kind}-diagnostics-${index}-${sha}`;
