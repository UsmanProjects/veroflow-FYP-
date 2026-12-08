// VeroFlow continuous testing pipeline.
// Runs a saved test suite against an APK, publishes the verdicts as JUnit results, and keeps the reports.
// Needs on the same machine: the emulator, Appium (port 4723) and the VeroFlow backend (port 8000) running.

pipeline {
    agent any

    parameters {
        choice(name: 'SUITE', choices: ['habitica.json', 'veroshop.json'], description: 'Suite file in backend/test_suites/')
        string(name: 'APK', defaultValue: '/home/usman-zulfiqar/Downloads/habitica.apk', description: 'APK to test (the new build)')
        choice(name: 'REPEAT', choices: ['1', '2', '3'], description: 'Runs per test case')
        string(name: 'BACKEND_DIR', defaultValue: '/home/usman-zulfiqar/Documents/veroflow/backend', description: 'VeroFlow backend folder')
    }

    // Nightly regression run at about 2 AM. Uncomment to enable.
    // triggers { cron('H 2 * * *') }

    options {
        timestamps()
        timeout(time: 6, unit: 'HOURS')
        buildDiscarder(logRotator(numToKeepStr: '30'))
    }

    stages {
        stage('Check environment') {
            steps {
                sh '''
                    set -e
                    adb devices | grep -w device || { echo "No Android device connected"; exit 1; }
                    curl -sf http://127.0.0.1:4723/status > /dev/null || { echo "Appium is not running on port 4723"; exit 1; }
                    curl -sf http://127.0.0.1:8000/settings || { echo "VeroFlow backend is not running on port 8000"; exit 1; }
                    test -f "$APK" || { echo "APK not found: $APK"; exit 1; }
                '''
            }
        }

        stage('Run test suite') {
            steps {
                script {
                    def code = sh(returnStatus: true, script: '''
                        cd "$BACKEND_DIR"
                        python3 run_suite.py --suite "$SUITE" --apk "$APK" --repeat "$REPEAT"
                    ''')
                    if (code == 1) {
                        currentBuild.result = 'UNSTABLE'      // at least one verdict differed from the expected one
                    } else if (code != 0) {
                        error("The suite could not run (exit code ${code})")
                    }
                }
            }
        }
    }

    post {
        always {
            sh '''
                rm -rf reports && mkdir -p reports
                latest=$(ls -td "$BACKEND_DIR"/storage/suites/suite_* 2>/dev/null | head -1)
                [ -n "$latest" ] && cp -r "$latest" reports/ || true
            '''
            junit allowEmptyResults: true, testResults: 'reports/*/junit.xml'
            archiveArtifacts allowEmptyArchive: true, artifacts: 'reports/**'
        }
    }
}
