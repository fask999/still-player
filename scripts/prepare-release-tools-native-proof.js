'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {fileRecordAt, regularBytes, assertNoLinks, HASH} = require('./package-public');
const {exact, writeJsonNew} = require('./release-public-integrity');

function readProof(buildOnlyFile, contractsPath, output) {
  const input = path.resolve(buildOnlyFile);
  const buildOnly = JSON.parse(regularBytes(path.dirname(input), path.basename(input)));
  exact(buildOnly, ['helperSha256', 'pluginSha256'], 'initial native binary hashes');
  if (!Object.values(buildOnly).every(hash => HASH.test(hash))) throw new Error('BuildOnly binary hash missing');
  const codeFile = 'exit-codes.txt', expected = ['node-version','gst-version','wasapi2-inspect','synthetic-corpus','pcm-fixture-source','fixture-build','native-pipe','native-typed-contracts'];
  const exits = regularBytes(contractsPath, codeFile).toString('utf8').trim().split(/\r?\n/);
  if (JSON.stringify(exits) !== JSON.stringify(expected.map(label => label + ' 0'))) throw new Error('Native contract command failed or changed');
  function suite(label, passed) {
    const name = label + '.stdout.log', text = regularBytes(contractsPath, name).toString('utf8');
    const values = {};
    for (const [field, count] of [['tests', passed], ['pass', passed], ['fail', 0], ['skipped', 0]]) {
      const matched = [...text.matchAll(new RegExp('^[ℹ#] ' + field + ' (\\d+)\\r?$', 'gm'))];
      if (matched.length !== 1 || Number(matched[0][1]) !== count) throw new Error('Native suite count drift: ' + label);
      if (field !== 'tests') values[field] = count;
    }
    return {...fileRecordAt(contractsPath, name), passed: values.pass, failed: values.fail, skipped: values.skipped};
  }
  const contracts = {exitCodes: fileRecordAt(contractsPath, codeFile), pipe: suite('native-pipe', 8), typed: suite('native-typed-contracts', 65)};
  const directory = assertNoLinks(output);
  if (!fs.statSync(directory).isDirectory()) throw new Error('Invalid native output directory');
  writeJsonNew(path.join(directory, 'release-native-proof.json'), {buildOnly, contracts});
}
if (require.main === module) {
  try {
    const args = process.argv.slice(2);
    if (args.length !== 3) throw new Error('Expected BuildOnly receipt, contracts directory and native output directory');
    readProof(...args);
  } catch (error) {process.stderr.write(error.message + '\n'); process.exitCode = 1;}
}
module.exports = {readProof};
