#!/usr/bin/env node

// Post-generation fixes for everything the generator cannot express.
// Idempotent; re-run after every generate. Every rule is numbered and
// commented; the run validates and fails without writing.
//
// Rules the shipped providers needed (see the skill's request-response-
// shaping.md, pagination-and-pushdown.md, scoping-and-auth.md), each
// available as a helper below:
//   1. path-level `servers` overrides pinning ROOT_PATHS back to API_BASE_URL
//      (normalize strips path-level servers, so this runs here)
//   2. request.nativeCasing on every method when the wire is camel/pascal
//      (paired with snake_case_aliases: true in provider_config.json)
//   3. DELETE-with-body naive translation (the generator only emits it for
//      POST/PUT/PATCH) so body attributes become WHERE keys
//   4. objectKey on POST-backed reads (the CSV objectKey applies to GET only)
//   5. method-level or document-level pagination
//   6. response transforms for non-JSON payloads ({contents} rows)
//   7. request transforms for bare-array bodies ('[{{ . }}]')
//   8. queryParamPushdown (LIMIT -> ?limit=, OData $filter, ...)
//   9. x-stackQL-alias on parameters
//
// Usage: npm run post-process

import fs from 'fs';
import path from 'path';
import yaml from 'js-yaml';
import {
  SERVICES_DIR, API_BASE_URL, SCOPE_PREFIX, ROOT_PATHS, WIRE_CASING,
  listServiceFiles, forEachMethod, sqlVerbOf, dumpYaml
} from './lib/spec_helpers.mjs';

if (!fs.existsSync(SERVICES_DIR)) {
  console.error(`Error: ${SERVICES_DIR} not found - run the generate step first`);
  process.exit(1);
}

const docs = new Map();
for (const f of listServiceFiles()) docs.set(f, yaml.load(fs.readFileSync(path.join(SERVICES_DIR, f), 'utf8')));
if (docs.size === 0) {
  console.error('Error: no generated service specs found');
  process.exit(1);
}

const errors = [];
const counts = {};
const bump = (k, n = 1) => { counts[k] = (counts[k] || 0) + n; };

// ---------------------------------------------------------------------------
// Helpers (generic; each is a rule you can call from RULES below)
// ---------------------------------------------------------------------------

// 1. Pin root paths (outside SCOPE_PREFIX) to the bare API base.
function pinRootPaths() {
  if (!SCOPE_PREFIX || ROOT_PATHS.length === 0) return;
  let found = 0;
  for (const [f, doc] of docs) {
    for (const p of ROOT_PATHS) {
      if (doc.paths?.[p]) { doc.paths[p].servers = [{ url: API_BASE_URL }]; found++; bump('root paths pinned'); }
    }
    for (const p of Object.keys(doc.paths || {})) {
      if (!ROOT_PATHS.includes(p) && p.startsWith(SCOPE_PREFIX)) errors.push(`${f}: path ${p} was not rebased onto the scoped server`);
    }
    const srv = doc.servers?.[0];
    if (!srv?.variables || !Object.values(srv.variables).some((v) => v['x-stackQL-envVar'])) errors.push(`${f}: top-level server lacks an x-stackQL-envVar variable`);
  }
  if (found === 0) errors.push(`none of ROOT_PATHS (${ROOT_PATHS.join(', ')}) exist in the generated services`);
}

// 2. request.nativeCasing on every method (or those matching filter).
function setNativeCasing(casing, filter = () => true) {
  if (!casing) return;
  for (const doc of docs.values()) {
    forEachMethod(doc, (method, ctx) => {
      if (!filter(ctx)) return;
      method.request = { ...(method.request || {}), nativeCasing: casing };
      bump(`nativeCasing: ${casing}`);
    });
  }
}

// 3. Naive request-body translation on DELETE methods that carry a body.
function naiveDeleteBodies() {
  for (const doc of docs.values()) {
    forEachMethod(doc, (method, { operation, verb }) => {
      if (verb !== 'delete' || !operation?.requestBody) return;
      method.config = { ...(method.config || {}), requestBodyTranslate: { algorithm: 'naive' } };
      bump('DELETE naive body');
    });
  }
}

// 4. objectKey on a method by (service, resource, method).
function setObjectKey(service, resource, methodName, objectKey) {
  const doc = docs.get(`${service}.yaml`);
  const method = doc?.components?.['x-stackQL-resources']?.[resource]?.methods?.[methodName];
  if (!method) { errors.push(`setObjectKey: ${service}.${resource}.${methodName} not found`); return; }
  method.response = { ...(method.response || {}), objectKey };
  bump('objectKey set');
}

// 5a. Method-level pagination. 5b. Document-level pagination on a service.
function setMethodPagination(service, resource, methodName, pagination) {
  const doc = docs.get(`${service}.yaml`);
  const method = doc?.components?.['x-stackQL-resources']?.[resource]?.methods?.[methodName];
  if (!method) { errors.push(`setMethodPagination: ${service}.${resource}.${methodName} not found`); return; }
  method.config = { ...(method.config || {}), pagination };
  bump('method pagination');
}
function setServicePagination(service, pagination) {
  const doc = docs.get(`${service}.yaml`);
  if (!doc) { errors.push(`setServicePagination: ${service}.yaml not found`); return; }
  doc['x-stackQL-config'] = { ...(doc['x-stackQL-config'] || {}), pagination };
  bump('service pagination');
}

// 6. Non-JSON response -> one row with a `contents` column.
function setContentsTransform(service, resource, methodName, wireMediaType) {
  const doc = docs.get(`${service}.yaml`);
  const method = doc?.components?.['x-stackQL-resources']?.[resource]?.methods?.[methodName];
  if (!method) { errors.push(`setContentsTransform: ${service}.${resource}.${methodName} not found`); return; }
  method.response = {
    ...(method.response || {}),
    mediaType: wireMediaType,
    overrideMediaType: 'application/json',
    schema_override: { type: 'array', items: { type: 'object', properties: { contents: { type: 'string' } } } },
    transform: { type: 'golang_template_text_v0.3.0', body: '[{"contents": {{ toJson . }}}]' }
  };
  bump('contents transform');
}

// 7. Request transform (e.g. '[{{ . }}]' to wrap a single-item body into the
// bare array the API expects; pair with bareArrayBodyToItem in pre_normalize).
function setRequestTransform(service, resource, methodName, body, type = 'golang_template_text_v0.3.0') {
  const doc = docs.get(`${service}.yaml`);
  const method = doc?.components?.['x-stackQL-resources']?.[resource]?.methods?.[methodName];
  if (!method) { errors.push(`setRequestTransform: ${service}.${resource}.${methodName} not found`); return; }
  method.request = { ...(method.request || {}), transform: { type, body } };
  bump('request transform');
}

// 8. queryParamPushdown at method, resource, service level (whole-block).
function setPushdown(service, pushdown, resource = null, methodName = null) {
  const doc = docs.get(`${service}.yaml`);
  if (!doc) { errors.push(`setPushdown: ${service}.yaml not found`); return; }
  let target = doc;
  let key = 'x-stackQL-config';
  if (resource) {
    target = doc.components?.['x-stackQL-resources']?.[resource];
    if (!target) { errors.push(`setPushdown: ${service}.${resource} not found`); return; }
    if (methodName) {
      target = target.methods?.[methodName];
      if (!target) { errors.push(`setPushdown: ${service}.${resource}.${methodName} not found`); return; }
      key = 'config';
    }
  }
  target[key] = { ...(target[key] || {}), queryParamPushdown: pushdown };
  bump('queryParamPushdown');
}

// 9. Alternative WHERE name for a parameter on an operation.
function setParamAlias(service, pathKey, verb, paramName, alias) {
  const doc = docs.get(`${service}.yaml`);
  const op = doc?.paths?.[pathKey]?.[verb];
  const param = (op?.parameters || []).find((p) => p.name === paramName);
  if (!param) { errors.push(`setParamAlias: ${service} ${verb} ${pathKey} parameter ${paramName} not found`); return; }
  param['x-stackQL-alias'] = alias;
  bump('parameter alias');
}

// Sanity: every service has resources; every resource has at least one method.
function validateResources() {
  for (const [f, doc] of docs) {
    const resources = doc.components?.['x-stackQL-resources'] || {};
    if (Object.keys(resources).length === 0) errors.push(`${f}: no x-stackQL-resources (an empty service fails the meta-route walk - exclude it in service_names.json or fix the mapping)`);
    for (const [name, res] of Object.entries(resources)) {
      if (Object.keys(res.methods || {}).length === 0) errors.push(`${f}: resource ${name} has no methods`);
    }
  }
}

// ---------------------------------------------------------------------------
// The rules, in numbered order (typesafe needs the generic three plus the
// retry validation; see the comments below for what the API does not need).
// ---------------------------------------------------------------------------

// 1. root paths outside the scoped server template
pinRootPaths();
// 2. snake_case surface (no-op when WIRE_CASING is null)
setNativeCasing(WIRE_CASING);
// 3. DELETE bodies
naiveDeleteBodies();
// 7. `state` takes a string, an object or an array (the vendor's content
// union, lowered to string by pre_normalize pass 2). stackql v1 coerces a body
// value by its declared type, so a JSON state would go out as JSON text. This
// transform sends `state` as the JSON it encodes when the whole string is a
// sequence of JSON tokens enclosed in {} or [], and as a string otherwise.
// The template language has no JSON parser, so the test is lexical: prose that
// merely starts and ends with brackets has bare words and stays a string, and
// token-valid but malformed JSON (`{"a" 1}`) reaches the API, which answers
// 4xx. The group is optional because getRegexpFirstMatch fails on no match.
const JSON_TOKENS = '(?:[\\s{}\\[\\]:,]|"(?:[^"\\\\\\x00-\\x1f]|\\\\.)*"|-?[0-9]+(?:\\.[0-9]+)?(?:[eE][-+]?[0-9]+)?|true|false|null)*';
setRequestTransform('systemone', 'evaluations', 'evaluate', [
  '{{- $sep := "" -}}',
  '{',
  '{{- range $key, $value := . -}}',
  '{{- $json := "" -}}',
  '{{- if eq $key "state" -}}',
  `{{- $json = getRegexpFirstMatch (printf "%v" $value) \`^(?:\\s*(\\{${JSON_TOKENS}\\}|\\[${JSON_TOKENS}\\])\\s*$)?\` -}}`,
  '{{- end -}}',
  '{{- $sep }}{{ toJson $key }}:{{ if $json }}{{ $json }}{{ else }}{{ toJson $value }}{{ end -}}',
  '{{- $sep = "," -}}',
  '{{- end -}}',
  '}'
].join('\n'), 'golang_template_json_v0.3.0');
// 4-6, 8, 9. not needed by the TypeSafe API: the evaluation POST returns one
// object row (no objectKey), neither operation pages or takes query
// parameters (no pagination, no pushdown), every response is JSON (no
// response transforms) and the wire is snake_case (no aliases). The retry policy for
// the vendor's 429 / 529 contract is the generator's --service-config
// (provider-dev/config/service_config.json); it must sit at service level
// because the engine does not consult a provider-level retry block
// (NOTES.md finding 7) - validated here so a Makefile change cannot drop it.
function validateServiceRetry() {
  for (const [f, doc] of docs) {
    const retry = doc['x-stackQL-config']?.retry;
    if (!retry || !Array.isArray(retry.retryable_methods) || !retry.retryable_methods.includes('POST')) {
      errors.push(`${f}: x-stackQL-config.retry with POST in retryable_methods is missing - generate must pass --service-config provider-dev/config/service_config.json`);
    }
  }
}
validateServiceRetry();

validateResources();

if (errors.length > 0) {
  console.error(`FAILED with ${errors.length} error(s), nothing written:`);
  for (const e of errors) console.error(`  ${e}`);
  process.exit(1);
}
for (const [f, doc] of docs) fs.writeFileSync(path.join(SERVICES_DIR, f), dumpYaml(doc));
console.log(`post_process: ${docs.size} service(s) written`);
for (const [k, v] of Object.entries(counts)) console.log(`  ${k}: ${v}`);
if (Object.keys(counts).length === 0) console.log('  (no rules applied)');

// The sqlVerbOf helper is exported for tests that need to know the verb a
// method landed in; referenced here so linters see it used.
void sqlVerbOf;
