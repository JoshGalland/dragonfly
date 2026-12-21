// CI for Dragonfly (Jenkins, scripted pipeline): install, type check, build, unit and API tests, the docs strict
// build and the browser tests, all as plain processes (no Docker on the build agent).
// The agent needs Node 22, npm, git, curl, Python 3 with venv, and the system libraries Chromium needs
// (Playwright's container image has them). Nothing here names a host: the Jenkins job decides where this runs.
// Works two ways: loaded by a job that has already checked the commit out on an agent, or as an ordinary
// "Pipeline script from SCM" job, where it takes an agent and checks out itself.

def runCi() {
  stage('Install') {
    sh 'node --version && npm --version && npm ci --no-audit --no-fund'
  }
  stage('Type check') {
    sh 'npm run typecheck'
  }
  stage('Build') {
    sh 'npm run build'
  }
  stage('Unit tests') {
    try {
      sh 'npx vitest run --reporter=default --reporter=junit --outputFile.junit=ci-results/unit.xml'
    } finally {
      junit(testResults: 'ci-results/unit.xml', allowEmptyResults: true)
    }
  }
  stage('Docs (strict)') {
    sh 'bin/docs-build'
  }
  stage('Browser tests') {
    try {
      sh 'PLAYWRIGHT_JUNIT_OUTPUT_FILE="$PWD/ci-results/e2e.xml" test-e2e/run-local.sh --reporter=list,junit'
    } finally {
      junit(testResults: 'ci-results/e2e.xml', allowEmptyResults: true)
      // Traces of failed tests (trace: retain-on-failure); empty on a green run.
      archiveArtifacts(artifacts: 'test-e2e/results/**', allowEmptyArchive: true)
    }
  }
}

if (env.NODE_NAME) {
  runCi()
} else {
  node {
    checkout scm
    runCi()
  }
}
