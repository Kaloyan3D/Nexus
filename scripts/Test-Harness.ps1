[CmdletBinding()]
param(
    [string]$InstallRoot,
    [string]$ReportPath,
    [ValidateRange(1, 3600)][int]$SuiteTimeoutSeconds = 480,
    # TASK-0024 audit mode: run EVERY suite even after failures, then exit
    # non-zero if any suite failed. Default behavior stays fail-fast.
    [switch]$ContinueOnFailure,
    # TASK-0024 test-only lane override: run the PowerShell suites under an
    # explicit host executable (e.g. the PowerShell 7 lane on Windows).
    # Production resolution (Get-AihPowerShellHost: powershell.exe on Windows,
    # pinned pwsh on POSIX) is untouched when this is omitted.
    [string]$PowerShellExecutable,
    # Suite lane. 'production' = suites for what the installed product ships and
    # enforces (includes the CCv2 durable-mutation RESTRICTION suites); 'ccv2-lab' =
    # deliberately NON-installed CCv2 research suites (active/durable machinery that the
    # product keeps disabled); 'all' (default) runs both. Nothing is deleted or weakened:
    # the lab lane is runnable on demand and its size is always printed. See
    # docs/testing/CCV2-LAB-SUITES.md.
    [ValidateSet('production','ccv2-lab','all')][string]$Lane = 'all',
    [ValidateSet('full','general','boundary')][string]$ProductionShard = 'full'
)

if ([string]::IsNullOrWhiteSpace($InstallRoot)) { $InstallRoot = Split-Path -Parent $PSScriptRoot }
$InstallRoot = [System.IO.Path]::GetFullPath($InstallRoot)
. (Join-Path $InstallRoot 'scripts/Common.ps1')
. (Join-Path $InstallRoot 'scripts/TestHarness.Reporting.ps1')

$layout = Get-AihLayout $InstallRoot
# Platform-aware PowerShell host: Windows keeps powershell.exe; POSIX uses the
# setup.sh-pinned runtime/pwsh/pwsh (with the same fallback chain as
# Get-AihPowerShellHost).
$powershell = Get-AihPowerShellHost $InstallRoot
if (-not [string]::IsNullOrWhiteSpace($PowerShellExecutable)) {
    if (-not (Test-Path -LiteralPath $PowerShellExecutable -PathType Leaf)) {
        throw "PowerShell executable override not found: $PowerShellExecutable"
    }
    $powershell = [System.IO.Path]::GetFullPath($PowerShellExecutable)
}
$suites = @(
    [ordered]@{ name='ContextRestrictedProductionV2'; script='tests/ContextRestrictedProductionV2.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextRestrictedProjectionV2'; script='tests/ContextRestrictedProjectionV2.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextRestrictedDshCompaction'; script='tests/ContextRestrictedDshCompaction.Tests.cjs'; executable=$layout.Node; kind='node'; env=@{ 'NEXUS_REQUIRE_CCV2_LIVE_HOST'='1' } },
    [ordered]@{ name='SetupUpgrade'; script='tests/SetupUpgrade.Tests.ps1'; executable=$powershell; kind='powershell' },
    [ordered]@{ name='CredentialsCompat'; script='tests/CredentialsCompat.Tests.ps1'; executable=$powershell; kind='powershell' },
    [ordered]@{ name='UpdateRootResolution'; script='tests/UpdateRootResolution.Tests.ps1'; executable=$powershell; kind='powershell' },
    [ordered]@{ name='SourceCredentialGuard'; script='tests/SourceCredentialGuard.Tests.ps1'; executable=$powershell; kind='powershell' },
    [ordered]@{ name='Harness'; script='tests/Harness.Tests.ps1'; executable=$powershell; kind='powershell' },
    [ordered]@{ name='TestHarness.Reporting'; script='tests/TestHarness.Reporting.Tests.ps1'; executable=$powershell; kind='powershell' },
    [ordered]@{ name='JsonSerialization'; script='tests/JsonSerialization.Tests.ps1'; executable=$powershell; kind='powershell' },
    [ordered]@{ name='EpistemicPolicy'; script='tests/EpistemicPolicy.Tests.ps1'; executable=$powershell; kind='powershell' },
    [ordered]@{ name='EngineeringTelemetry'; script='tests/EngineeringTelemetry.Tests.ps1'; executable=$powershell; kind='powershell' },
    [ordered]@{ name='ContextCompaction'; script='tests/ContextCompaction.Tests.ps1'; executable=$powershell; kind='powershell' },
    [ordered]@{ name='ControllerRouting'; script='tests/ControllerRouting.Tests.ps1'; executable=$powershell; kind='powershell' },
    [ordered]@{ name='TaskIdentity'; script='tests/TaskIdentity.Tests.ps1'; executable=$powershell; kind='powershell' },
    [ordered]@{ name='EngineeringProfiles'; script='tests/EngineeringProfiles.Tests.ps1'; executable=$powershell; kind='powershell' },
    [ordered]@{ name='EngineeringProfileEditor'; script='tests/EngineeringProfileEditor.Tests.ps1'; executable=$powershell; kind='powershell' },
    [ordered]@{ name='NexusProfiles'; script='tests/NexusProfiles.Tests.ps1'; executable=$powershell; kind='powershell' },
    [ordered]@{ name='MuseProvider'; script='tests/MuseProvider.Tests.ps1'; executable=$powershell; kind='powershell' },
    [ordered]@{ name='MuseAgentPlane'; script='tests/MuseAgentPlane.Tests.ps1'; executable=$powershell; kind='powershell' },
    [ordered]@{ name='MuseInstall'; script='tests/MuseInstall.Tests.ps1'; executable=$powershell; kind='powershell' },
    [ordered]@{ name='SourceCompleteness'; script='tests/SourceCompleteness.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='MusePresetDependencyClosure'; script='tests/MusePresetDependencyClosure.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='MusePresetCleanInstall'; script='tests/MusePresetCleanInstall.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ControllerPresetCleanInstall'; script='tests/ControllerPresetCleanInstall.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ControllerPresetInstalled'; script='tests/ControllerPresetInstalled.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='VisualReview'; script='tests/VisualReview.Tests.ps1'; executable=$powershell; kind='powershell' },
    [ordered]@{ name='VisualLoop'; script='tests/VisualLoop.Tests.ps1'; executable=$powershell; kind='powershell' },
    [ordered]@{ name='NexusWorkspace'; script='tests/NexusWorkspace.Tests.ps1'; executable=$powershell; kind='powershell' },
    [ordered]@{ name='Intelligence.Concurrency'; script='tests/Intelligence.Concurrency.Tests.ps1'; executable=$powershell; kind='powershell' },
    [ordered]@{ name='NexusSkills'; script='tests/NexusSkills.Tests.ps1'; executable=$powershell; kind='powershell' },
    [ordered]@{ name='Intelligence.Registry'; script='tests/Intelligence.Registry.Tests.ps1'; executable=$powershell; kind='powershell' },
    [ordered]@{ name='Intelligence.Scanning'; script='tests/Intelligence.Scanning.Tests.ps1'; executable=$powershell; kind='powershell' },
    [ordered]@{ name='Intelligence.Snapshots'; script='tests/Intelligence.Snapshots.Tests.ps1'; executable=$powershell; kind='powershell' },
    [ordered]@{ name='Intelligence.EndToEnd'; script='tests/Intelligence.EndToEnd.Tests.ps1'; executable=$powershell; kind='powershell' },
    [ordered]@{ name='Intelligence.IgnoreRegression'; script='tests/Intelligence.IgnoreRegression.Tests.ps1'; executable=$powershell; kind='powershell' },
    [ordered]@{ name='Intelligence.SnapshotModules'; script='tests/Intelligence.SnapshotModules.Tests.ps1'; executable=$powershell; kind='powershell' },
    [ordered]@{ name='Intelligence.CodeFoundation'; script='tests/Intelligence.CodeFoundation.Tests.ps1'; executable=$powershell; kind='powershell' },
    [ordered]@{ name='Intelligence.CodeParsing'; script='tests/Intelligence.CodeParsing.Tests.ps1'; executable=$powershell; kind='powershell' },
    [ordered]@{ name='Intelligence.CodeIntelligence'; script='tests/Intelligence.CodeIntelligence.Tests.ps1'; executable=$powershell; kind='powershell' },
    [ordered]@{ name='Intelligence.CodeScale'; script='tests/Intelligence.CodeScale.Tests.ps1'; executable=$powershell; kind='powershell' },
    [ordered]@{ name='AihController'; script='tests/AihController.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='VisualControllerLifecycle'; script='tests/VisualControllerLifecycle.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='VisualReviewBridge'; script='tests/VisualReviewBridge.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='VisualStructuredOutput'; script='tests/VisualStructuredOutput.Tests.mjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusSkillsRuntime'; script='tests/NexusSkills.Runtime.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusProfilesRuntime'; script='tests/NexusProfiles.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='MuseProviderRuntime'; script='tests/MuseProvider.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='MuseReasoningGovernor'; script='tests/MuseReasoningGovernor.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='MuseReasoningRuntime'; script='tests/MuseReasoningRuntime.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='MuseReasoningSignals'; script='tests/MuseReasoningSignals.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='MuseReasoningActivity'; script='tests/MuseReasoningActivity.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='MuseIsolation'; script='tests/MuseIsolation.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ControllerRouteSelection'; script='tests/ControllerRouteSelection.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusRouteAdmission'; script='tests/NexusRouteAdmission.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextCompactionBridge'; script='tests/ContextCompactionBridge.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextCompactionAcceptance'; script='tests/ContextCompactionAcceptance.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextCompactionCrash'; script='tests/ContextCompactionCrash.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextCompactionF1Loop'; script='tests/ContextCompactionF1Loop.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextCompactionF2Prod'; script='tests/ContextCompactionF2Prod.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextCompactionF5Prod'; script='tests/ContextCompactionF5Prod.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextCompactionXProc'; script='tests/ContextCompactionXProc.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextCompactionPartial'; script='tests/ContextCompactionPartial.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextCompactionF5Slow'; script='tests/ContextCompactionF5Slow.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='MuseEgressCleanup'; script='tests/MuseEgressCleanup.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusEngineContract'; script='tests/NexusEngineContract.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='EpistemicProductionHardening'; script='tests/EpistemicProductionHardening.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='AihControllerIdentity'; script='tests/AihControllerIdentity.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusControllerPanel'; script='tests/NexusControllerPanel.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='PlatformSupport'; script='tests/PlatformSupport.Tests.ps1'; executable=$powershell; kind='powershell' },
    [ordered]@{ name='PlatformPortability'; script='tests/PlatformPortability.Tests.ps1'; executable=$powershell; kind='powershell' },
    [ordered]@{ name='StartupProviderIsolation'; script='tests/StartupProviderIsolation.Tests.ps1'; executable=$powershell; kind='powershell' },
    [ordered]@{ name='PowerShellPortability'; script='tests/PowerShellPortability.Tests.ps1'; executable=$powershell; kind='powershell' },
    [ordered]@{ name='RegistryInstalledRuntime'; script='tests/RegistryInstalledRuntime.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='AihControllerHost'; script='tests/AihControllerHost.Tests.cjs'; executable=$layout.Node; kind='node' },
    # P1 plugin-first foundation: host Nexus Controller, strategy boundary, legacy runner, bridge parity.
    [ordered]@{ name='NexusControllerCore'; script='tests/NexusControllerCore.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusLegacyCli'; script='tests/NexusLegacyCli.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusControllerBridge'; script='tests/NexusControllerBridge.Tests.cjs'; executable=$layout.Node; kind='node' },
    # P2-A Controller authority consolidation: single binding writer, host ownership, task API, real-host owner-peer gate.
    [ordered]@{ name='NexusBindingAuthority'; script='tests/NexusBindingAuthority.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusHostOwnership'; script='tests/NexusHostOwnership.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusTaskApi'; script='tests/NexusTaskApi.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusOwnerPeerGuard'; script='tests/NexusOwnerPeerGuard.Tests.mjs'; executable=$layout.Node; kind='node' },
    # P2-B1 secure host and managed-admission prerequisites: enforced ownership (real hosts), IPC, CLI subset, intake/broker contracts.
    [ordered]@{ name='NexusHostEnforcement'; script='tests/NexusHostEnforcement.Tests.mjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusIpc'; script='tests/NexusIpc.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusCli'; script='tests/NexusCli.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusIntakeContract'; script='tests/NexusIntakeContract.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusManagedIntake'; script='tests/NexusManagedIntake.Tests.cjs'; executable=$layout.Node; kind='node' },
    # P2-B2B real host (pinned DSH): managed submission stays fail-closed without the verified gateway hook.
    [ordered]@{ name='NexusManagedTasksRealHost'; script='tests/NexusManagedTasks.RealHost.Tests.mjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusNovaBoundaryRealHost'; script='tests/NexusNovaBoundary.RealHost.Tests.mjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusNovaSimple'; script='tests/NexusNovaSimple.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusNovaSimpleRealHost'; script='tests/NexusNovaSimple.RealHost.Tests.mjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusNovaSandboxRealHost'; script='tests/NexusNovaSandbox.RealHost.Tests.mjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusNovaShellRealHost'; script='tests/NexusNovaShell.RealHost.Tests.mjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusNovaJobsRealHost'; script='tests/NexusNovaJobs.RealHost.Tests.mjs'; executable=$layout.Node; kind='node' },
    # P5 (first package) Nova Complex: provider-neutral model/role registry, orchestrator + one worker (deterministic + real DSH host).
    [ordered]@{ name='NexusNovaModelRoles'; script='tests/NexusNovaModelRoles.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusNovaComplex'; script='tests/NexusNovaComplex.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusNovaComplexRealHost'; script='tests/NexusNovaComplex.RealHost.Tests.mjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusNovaParallelCore'; script='tests/NexusNovaParallelCore.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusNovaParallel'; script='tests/NexusNovaParallel.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusNovaParallelRecovery'; script='tests/NexusNovaParallel.Recovery.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusNovaParallelRealHost'; script='tests/NexusNovaParallel.RealHost.Tests.mjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusNovaParallelHeavyTask'; script='tests/NexusNovaParallel.HeavyTaskValidation.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusNovaHold'; script='tests/NexusNovaHold.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusNovaHoldParallel'; script='tests/NexusNovaHold.Parallel.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusNovaRouterCore'; script='tests/NexusNovaRouter.Core.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusNovaRouter'; script='tests/NexusNovaRouter.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusNovaRouterRecovery'; script='tests/NexusNovaRouter.Recovery.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusNovaRouterCampaignFixtures'; script='tests/NexusNovaRouter.CampaignFixtures.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusNovaCalibrationCorpus'; script='tests/NexusNovaCalibrationCorpus.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusNovaRouterRealHost'; script='tests/NexusNovaRouter.RealHost.Tests.mjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusNovaSentryCore'; script='tests/NexusNovaSentry.Core.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusNovaSentryToolchains'; script='tests/NexusNovaSentryToolchains.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusNovaReviewerContext'; script='tests/NexusNovaReviewerContext.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusNovaN03Repair'; script='tests/NexusNovaN03Repair.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusNovaN03Crash'; script='tests/NexusNovaN03Crash.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusNovaFeaturePlan'; script='tests/NexusNovaFeaturePlan.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusNovaWorkspaceSnapshot'; script='tests/NexusNovaWorkspaceSnapshot.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusNovaToolchain'; script='tests/NexusNovaToolchain.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusNovaStreamTimeout'; script='tests/NexusNovaStreamTimeout.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusNovaJobs'; script='tests/NexusNovaJobs.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusNovaCheckSandbox'; script='tests/NexusNovaCheckSandbox.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusNovaRecovery'; script='tests/NexusNovaRecovery.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusNovaBudgetClasses'; script='tests/NexusNovaBudgetClasses.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusNovaContainmentSafety'; script='tests/NexusNovaContainmentSafety.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusNovaProductionActivation'; script='tests/NexusNovaProductionActivation.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusNovaCli'; script='tests/NexusNovaCli.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusNovaConversationContinuity'; script='tests/NexusNovaConversationContinuity.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusNovaWorkUnits'; script='tests/NexusNovaWorkUnits.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusSentryDesktopConnector'; script='tests/NexusSentryDesktopConnector.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusNovaSentry'; script='tests/NexusNovaSentry.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusNovaSentryRecovery'; script='tests/NexusNovaSentry.Recovery.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusNovaSentryFoundation'; script='tests/NexusNovaSentry.Foundation.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusNovaSentryP2Core'; script='tests/NexusNovaSentry.P2.Core.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusNovaSentryP2Ledger'; script='tests/NexusNovaSentry.P2.Ledger.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusNovaSentryP2'; script='tests/NexusNovaSentry.P2.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusNovaSentryP2Foundation'; script='tests/NexusNovaSentry.P2.Foundation.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusNovaSentryQualificationCore'; script='tests/NexusNovaSentry.Qualification.Core.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusNovaSentryQualificationPipeline'; script='tests/NexusNovaSentry.Qualification.Pipeline.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusNovaSentryQualificationPolicy'; script='tests/NexusNovaSentry.Qualification.Policy.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusNovaSentryQualificationEvidence'; script='tests/NexusNovaSentry.Qualification.Evidence.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusNovaUiTimeline'; script='tests/NexusNovaUi.Timeline.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusNovaUiDashboard'; script='tests/NexusNovaUi.Dashboard.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusNovaLifecycle'; script='tests/NexusNovaLifecycle.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusNovaActivation'; script='tests/NexusNovaActivation.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusNovaUiActivity'; script='tests/NexusNovaUi.Activity.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusOperatorPresence'; script='tests/NexusOperatorPresence.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusNovaRealStrategies'; script='tests/NexusNovaRealStrategies.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusNovaSentryRevalidation'; script='tests/NexusNovaSentryRevalidation.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusNovaSentryEvidenceRevalidation'; script='tests/NexusNovaSentryEvidenceRevalidation.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusSecurityRegression'; script='tests/NexusSecurityRegression.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusNovaScanBudgetInvariants'; script='tests/NexusNovaScanBudgetInvariants.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusNovaNativeChat'; script='tests/NexusNovaNativeChat.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusNovaIndependence'; script='tests/NexusNovaIndependence.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusNovaIndependenceRealHost'; script='tests/NexusNovaIndependence.RealHost.Tests.mjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusNovaRealLedgerReplay'; script='tests/NexusNovaRealLedgerReplay.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ControllerRequestBoundaryEffort'; script='tests/ControllerRequestBoundaryEffort.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='MuseGovernorEffortRealHost'; script='tests/NexusMuseGovernorEffort.RealHost.Tests.mjs'; executable=$layout.Node; kind='node' },
    # P2-B2C session durability: format-v4 source kinds, protected-head notice ordering, identity ledger.
    [ordered]@{ name='NexusSessionDurability'; script='tests/NexusSessionDurability.Tests.cjs'; executable=$layout.Node; kind='node' },
    # P2-B2C real host: fresh Dual/Muse sessions (first message armed at claim) survive full restarts.
    [ordered]@{ name='NexusSessionColdRestoreRealHost'; script='tests/NexusSessionColdRestore.RealHost.Tests.mjs'; executable=$layout.Node; kind='node' },
    # P2-B2C real host (pinned DSH): historical broken-session holds, tool pairing across restart, submit still refused.
    [ordered]@{ name='NexusDurabilityRestartRealHost'; script='tests/NexusDurabilityRestart.RealHost.Tests.mjs'; executable=$layout.Node; kind='node' },
    # P2-B2D verification and operator recovery through the shared Task API.
    [ordered]@{ name='NexusTaskVerification'; script='tests/NexusTaskVerification.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusTaskVerificationRealHost'; script='tests/NexusTaskVerification.RealHost.Tests.mjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusTaskContinuation'; script='tests/NexusTaskContinuation.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusTaskContinuationRealHost'; script='tests/NexusTaskContinuation.RealHost.Tests.mjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusTaskGates'; script='tests/NexusTaskGates.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusTaskGatesRealHost'; script='tests/NexusTaskGates.RealHost.Tests.mjs'; executable=$layout.Node; kind='node' },
    # P3/N01 Nova foundation: Controller-owned journal, lifecycle/effect/evidence contracts, real process-kill durability, legacy isolation.
    [ordered]@{ name='NexusNovaJournal'; script='tests/NexusNovaJournal.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusNovaDurabilityRealProcess'; script='tests/NexusNovaDurability.RealProcess.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusNovaLegacyIsolation'; script='tests/NexusNovaLegacyIsolation.Tests.cjs'; executable=$layout.Node; kind='node' },
    # P3/N02 admission and budget: eligibility, hierarchical budgets, durable permits, recovery (deterministic + real process).
    [ordered]@{ name='NexusNovaAdmission'; script='tests/NexusNovaAdmission.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusNovaAdmissionRealProcess'; script='tests/NexusNovaAdmission.RealProcess.Tests.cjs'; executable=$layout.Node; kind='node' },
    # P3/N03 candidate verification: immutable snapshot, plan/checks/verdict, independent review (deterministic + real process).
    [ordered]@{ name='NexusNovaVerification'; script='tests/NexusNovaVerification.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusNovaVerificationRealProcess'; script='tests/NexusNovaVerification.RealProcess.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusNovaController'; script='tests/NexusNovaController.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusNovaControllerRealProcess'; script='tests/NexusNovaController.RealProcess.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextCheckpointV2'; script='tests/ContextCheckpointV2.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextTrustV2'; script='tests/ContextTrustV2.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextSnapshotV2'; script='tests/ContextSnapshotV2.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextSafePointV2'; script='tests/ContextSafePointV2.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextSafePointV2LiveHost'; script='tests/ContextSafePointV2LiveHost.Tests.cjs'; executable=$layout.Node; kind='node'; env=@{ 'NEXUS_REQUIRE_CCV2_LIVE_HOST'='1' } },
    [ordered]@{ name='ContextCheckpointabilityV2'; script='tests/ContextCheckpointabilityV2.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextCheckpointabilityV2LiveHost'; script='tests/ContextCheckpointabilityV2LiveHost.Tests.cjs'; executable=$layout.Node; kind='node'; env=@{ 'NEXUS_REQUIRE_CCV2_LIVE_HOST'='1' } },
    [ordered]@{ name='ContextPressureV2'; script='tests/ContextPressureV2.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextRetentionV2'; script='tests/ContextRetentionV2.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextPressureRetentionV2LiveHost'; script='tests/ContextPressureRetentionV2LiveHost.Tests.cjs'; executable=$layout.Node; kind='node'; env=@{ 'NEXUS_REQUIRE_CCV2_LIVE_HOST'='1' } },
    [ordered]@{ name='ContextShadowV2'; script='tests/ContextShadowV2.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextShadowV2LiveHost'; script='tests/ContextShadowV2LiveHost.Tests.cjs'; executable=$layout.Node; kind='node'; env=@{ 'NEXUS_REQUIRE_CCV2_LIVE_HOST'='1' } },
    [ordered]@{ name='ContextActiveApplyV2'; script='tests/ContextActiveApplyV2.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextActiveApplyV2LiveHost'; script='tests/ContextActiveApplyV2LiveHost.Tests.cjs'; executable=$layout.Node; kind='node'; env=@{ 'NEXUS_REQUIRE_CCV2_LIVE_HOST'='1' } },
    [ordered]@{ name='ContextActiveApplyV2XProc'; script='tests/ContextActiveApplyV2XProc.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextGenerationRuntimeV2'; script='tests/ContextGenerationRuntimeV2.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextGenerationRuntimeV2LiveHost'; script='tests/ContextGenerationRuntimeV2LiveHost.Tests.cjs'; executable=$layout.Node; kind='node'; env=@{ 'NEXUS_REQUIRE_CCV2_LIVE_HOST'='1' } },
    [ordered]@{ name='ContextGenerationRuntimeV2XProc'; script='tests/ContextGenerationRuntimeV2XProc.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextRecoveryV2'; script='tests/ContextRecoveryV2.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextRecoveryV2XProc'; script='tests/ContextRecoveryV2XProc.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextRecoveryV2LiveHost'; script='tests/ContextRecoveryV2LiveHost.Tests.cjs'; executable=$layout.Node; kind='node'; env=@{ 'NEXUS_REQUIRE_CCV2_LIVE_HOST'='1' } },
    [ordered]@{ name='ContextCompactionV2DshGenerationProof'; script='tests/ContextCompactionV2DshGenerationProof.Tests.cjs'; executable=$layout.Node; kind='node'; env=@{ 'NEXUS_REQUIRE_CCV2_LIVE_HOST'='1' } },
    [ordered]@{ name='ContextCompactionV2Operation'; script='tests/ContextCompactionV2Operation.Tests.cjs'; executable=$layout.Node; kind='node'; env=@{ 'NEXUS_REQUIRE_CCV2_LIVE_HOST'='1' } },
    [ordered]@{ name='ContextCompactionV2FoundationHardening'; script='tests/ContextCompactionV2FoundationHardening.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextCompleteTaskV2'; script='tests/ContextCompleteTaskV2.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextCompleteTaskV2LiveHost'; script='tests/ContextCompleteTaskV2LiveHost.Tests.cjs'; executable=$layout.Node; kind='node'; env=@{ 'NEXUS_REQUIRE_CCV2_LIVE_HOST'='1' } },
    [ordered]@{ name='ContextCompleteTaskV2XProc'; script='tests/ContextCompleteTaskV2XProc.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextPageV2'; script='tests/ContextPageV2.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextPageStoreV2'; script='tests/ContextPageStoreV2.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextPageStoreV2Crash'; script='tests/ContextPageStoreV2Crash.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextPageStoreV2XProc'; script='tests/ContextPageStoreV2XProc.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextPageStoreV2Fallback'; script='tests/ContextPageStoreV2Fallback.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextPageStoreV2FallbackXProc'; script='tests/ContextPageStoreV2FallbackXProc.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextPageStoreV2Secrets'; script='tests/ContextPageStoreV2Secrets.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextPageStoreV2Advisory'; script='tests/ContextPageStoreV2Advisory.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextEvidenceRehydrationV2'; script='tests/ContextEvidenceRehydrationV2.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextEvidenceRehydrationV2LiveHost'; script='tests/ContextEvidenceRehydrationV2LiveHost.Tests.cjs'; executable=$layout.Node; kind='node'; env=@{ 'NEXUS_REQUIRE_CCV2_LIVE_HOST'='1' } },
    [ordered]@{ name='ContextEvidenceRehydrationV2XProc'; script='tests/ContextEvidenceRehydrationV2XProc.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextEvidenceRehydrationV2H'; script='tests/ContextEvidenceRehydrationV2H.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextMemoryTierV2'; script='tests/ContextMemoryTierV2.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextMemoryTierV2XProc'; script='tests/ContextMemoryTierV2XProc.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextMemoryTierV2H'; script='tests/ContextMemoryTierV2H.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextViewV2'; script='tests/ContextViewV2.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextViewV2XProc'; script='tests/ContextViewV2XProc.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextCompilerV2'; script='tests/ContextCompilerV2.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextCompilerV2XProc'; script='tests/ContextCompilerV2XProc.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextCompilerV2H'; script='tests/ContextCompilerV2H.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextRetrieverV2'; script='tests/ContextRetrieverV2.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextRetrieverV2XProc'; script='tests/ContextRetrieverV2XProc.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextRetrieverV2H'; script='tests/ContextRetrieverV2H.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextBudgetAllocatorV2'; script='tests/ContextBudgetAllocatorV2.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextBudgetAllocatorV2XProc'; script='tests/ContextBudgetAllocatorV2XProc.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextBudgetAllocatorV2H'; script='tests/ContextBudgetAllocatorV2H.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextCompressionLadderV2'; script='tests/ContextCompressionLadderV2.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextCompressionLadderV2XProc'; script='tests/ContextCompressionLadderV2XProc.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextCompressionLadderV2H'; script='tests/ContextCompressionLadderV2H.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextPromptLayoutV2'; script='tests/ContextPromptLayoutV2.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextPromptLayoutV2XProc'; script='tests/ContextPromptLayoutV2XProc.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextCompilerShadowV2'; script='tests/ContextCompilerShadowV2.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextCompilerShadowV2XProc'; script='tests/ContextCompilerShadowV2XProc.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextCompilerShadowHostV2'; script='tests/ContextCompilerShadowHostV2.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextModelCapabilityV2'; script='tests/ContextModelCapabilityV2.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextPromptRendererV2'; script='tests/ContextPromptRendererV2.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextCompilerActiveV2'; script='tests/ContextCompilerActiveV2.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextCompilerActiveV2XProc'; script='tests/ContextCompilerActiveV2XProc.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextCompilerActiveHostV2'; script='tests/ContextCompilerActiveHostV2.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextTokenizerDeepseekV4'; script='tests/ContextTokenizerDeepseekV4.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextTokenizerDeepseekV4XProc'; script='tests/ContextTokenizerDeepseekV4XProc.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextCompilerActiveDeepseekV4'; script='tests/ContextCompilerActiveDeepseekV4.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextCompilerActiveMuseRoutesV2'; script='tests/ContextCompilerActiveMuseRoutesV2.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextRemoteCounterMuseV2'; script='tests/ContextRemoteCounterMuseV2.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextRemoteCounterResilienceV2'; script='tests/ContextRemoteCounterResilienceV2.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextCompilerActiveMuseV2'; script='tests/ContextCompilerActiveMuseV2.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextCompilerActiveOpencodeV2'; script='tests/ContextCompilerActiveOpencodeV2.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextAuthorityCertificationV2'; script='tests/ContextAuthorityCertificationV2.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextCompilerActiveOpencodeHostV2'; script='tests/ContextCompilerActiveOpencodeHostV2.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextActivationPressureV2'; script='tests/ContextActivationPressureV2.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextR1RealSessionContracts'; script='tests/ContextR1RealSessionContracts.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextMemoryProducerV2'; script='tests/ContextMemoryProducerV2.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextCompactionV2'; script='tests/ContextCompactionV2.Tests.ps1'; executable=$powershell; kind='powershell' },
    [ordered]@{ name='ComposedRoutingAuthority'; script='tests/ComposedRoutingAuthority.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ComposedRoutingMatrix'; script='tests/ComposedRoutingMatrix.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextCompactionF10ReaderBounds'; script='tests/ContextCompactionF10ReaderBounds.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextCompactionF4Privacy'; script='tests/ContextCompactionF4Privacy.Tests.ps1'; executable=$powershell; kind='powershell' },
    [ordered]@{ name='ContextCompactionF6UsageRace'; script='tests/ContextCompactionF6UsageRace.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextCompactionF7Telemetry'; script='tests/ContextCompactionF7Telemetry.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextCompactionF8GitFacts'; script='tests/ContextCompactionF8GitFacts.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextCompactionF9TailBound'; script='tests/ContextCompactionF9TailBound.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ContextWireProjectorResponsesV2'; script='tests/ContextWireProjectorResponsesV2.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='ControllerSessionBootstrap'; script='tests/ControllerSessionBootstrap.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='DeepSeekRequestBoundaryHost'; script='tests/DeepSeekRequestBoundaryHost.Tests.cjs'; executable=$layout.Node; kind='node'; completionMarker='NEXUS SUITE COMPLETE: DeepSeekRequestBoundaryHost' },
    [ordered]@{ name='MixedPresetShellEnv'; script='tests/MixedPresetShellEnv.Tests.cjs'; executable=$layout.Node; kind='node'; env=@{ 'NEXUS_RUNTIME_ROOT'=$InstallRoot } },
    [ordered]@{ name='DeepSeekIsolation'; script='tests/DeepSeekIsolation.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='EngineeringIsolation'; script='tests/EngineeringIsolation.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='MuseOpenCodeGoRuntime'; script='tests/MuseOpenCodeGo.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='MuseOpenCodeGo'; script='tests/MuseOpenCodeGo.Tests.ps1'; executable=$powershell; kind='powershell' },
    [ordered]@{ name='MuseOpenCodeSession'; script='tests/MuseOpenCodeSession.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusModeContract'; script='tests/NexusModeContract.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusModeNovaDefault'; script='tests/NexusModeNovaDefault.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusWorkspaceGuard'; script='tests/NexusWorkspaceGuard.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusComposerSeat'; script='tests/NexusComposerSeat.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusSessionIdentity'; script='tests/NexusSessionIdentity.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='NexusModeDefaultRoute'; script='tests/NexusModeDefaultRoute.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='HarnessLanes'; script='tests/HarnessLanes.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='PlatformDetachedLifecycle'; script='tests/PlatformDetachedLifecycle.Tests.ps1'; executable=$powershell; kind='powershell' },
    [ordered]@{ name='PreferredRouteContract'; script='tests/PreferredRouteContract.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='RoutingIntegrity'; script='tests/RoutingIntegrity.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='RuntimeRoutingTrace'; script='tests/RuntimeRoutingTrace.Tests.cjs'; executable=$layout.Node; kind='node' },
    [ordered]@{ name='StartupLifecycle'; script='tests/StartupLifecycle.Tests.ps1'; executable=$powershell; kind='powershell' },
    [ordered]@{ name='VisualCaptureTarget'; script='tests/VisualCaptureTarget.Tests.ps1'; executable=$powershell; kind='powershell' },
    [ordered]@{ name='VisualPacketIntegrity'; script='tests/VisualPacketIntegrity.Tests.ps1'; executable=$powershell; kind='powershell' }
)

# ---- Suite lanes (see docs/testing/CCV2-LAB-SUITES.md) ----
# The lab lane is exactly the CCv2 research suites: any suite whose name carries the V2 /
# DeepseekV4 tokenizer / R1 real-session markers, EXCEPT the ContextRestricted* suites, which
# enforce the shipped restriction (and ordinary DSH compaction with CCv2 disabled) and are
# production. tests/HarnessLanes.Tests.cjs pins this partition.
function Get-AihSuiteLane([string]$Name) {
    if ($Name -like 'ContextRestricted*') { return 'production' }
    if ($Name -match 'V2' -or $Name -like 'ContextR1RealSessionContracts' -or $Name -like 'ContextTokenizerDeepseekV4*' -or $Name -like 'ContextCompilerActiveDeepseekV4') { return 'ccv2-lab' }
    return 'production'
}
foreach ($suite in $suites) { $suite['lane'] = Get-AihSuiteLane $suite.name }
$labCount = @($suites | Where-Object { $_.lane -eq 'ccv2-lab' }).Count
$productionCount = @($suites | Where-Object { $_.lane -eq 'production' }).Count
if ($Lane -ne 'all') { $suites = @($suites | Where-Object { $_.lane -eq $Lane }) }
if ($ProductionShard -ne 'full') {
    if ($Lane -ne 'production') { throw 'Production shards require the production lane' }
    $boundaryName = 'DeepSeekRequestBoundaryHost'
    if (@($suites | Where-Object name -CEQ $boundaryName).Count -ne 1) { throw 'Expected exactly one boundary suite' }
    if ($ProductionShard -eq 'boundary') { $suites = @($suites | Where-Object name -CEQ $boundaryName) }
    else { $suites = @($suites | Where-Object name -CNE $boundaryName) }
}
Write-Host ('HARNESS LANE: {0} | production suites {1} | ccv2-lab suites {2} | running {3}' -f $Lane, $productionCount, $labCount, $suites.Count)
if ($Lane -eq 'production') { Write-Host ('NOTE: {0} CCv2 lab suites are not run in this lane; run -Lane ccv2-lab (docs/testing/CCV2-LAB-SUITES.md).' -f $labCount) }

# Active durable CCv2 is deliberately disabled in shipped production. Retain
# the original algorithm assertions in a private, explicitly labelled fixture;
# they cannot establish production fencing/readiness. Never adapt the production
# restriction proofs. The unfinished red fencing campaign remains separate.
$researchRunner = Join-Path $InstallRoot 'tests/Ccv2ResearchRunner.cjs'
$researchNode = [string]$layout.Node
$researchSuites = @(& $researchNode $researchRunner '--list' | ConvertFrom-Json)
if ($LASTEXITCODE -ne 0) { throw 'Cannot classify CCv2 research suites' }
$started = [DateTime]::UtcNow
$suiteResults = [Collections.Generic.List[object]]::new()
$rawLines = [Collections.Generic.List[string]]::new()
$harnessExitCode = 0
# TASK-0026: every suite child (PowerShell and Node) inherits the TOOLCHAIN
# anchor - the tree that owns runtime/ - so fixture-scoped scenarios whose
# logical InstallRoot carries no runtime still resolve the real pinned Node
# and PowerShell runtimes. Process-scoped; never persisted, never a shell
# profile change, and the pre-existing PATH stays behind the pinned prefix.
$env:AIH_TOOLCHAIN_ROOT = $InstallRoot
# Actual DSH composition proofs must load this installation's pinned substrate
# on either platform, rather than a developer's unrelated default install.
$env:NEXUS_RUNTIME_ROOT = $InstallRoot
$env:AIH_HOST_APP = $layout.App
foreach ($suite in $suites) {
    $suiteStarted = [DateTime]::UtcNow
    $scriptPath = Join-Path $InstallRoot $suite.script
    # Materialize the property before call-operator use. In Windows
    # PowerShell, `& $suite.executable` is parsed as invoking `$suite` with a
    # member-like argument and can truncate a drive-qualified path to `C`.
    $executable = [string]$suite.executable
    $arguments = if ($suite.kind -eq 'powershell') { @('-NoLogo','-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',$scriptPath,'-InstallRoot',$InstallRoot) } else { @($scriptPath) }
    $verificationScope = 'production'
    if ($researchSuites -contains [IO.Path]::GetFileName($scriptPath)) {
        $verificationScope = 'research-only-active-algorithms'
        $executable = [string]$layout.Node
        $arguments = @($researchRunner, [IO.Path]::GetFileName($scriptPath))
    }
    # An if-expression unwraps a one-item array in Windows PowerShell 5.1.
    # Re-wrap it before splatting or the Node script path is enumerated into
    # characters and Node receives only the drive letter (`C`) as argv[1].
    $arguments = @($arguments)
    $commandText = '"' + $executable + '" ' + (($arguments | ForEach-Object { '"' + ([string]$_).Replace('"','\"') + '"' }) -join ' ')
    $rawLines.Add(('===== SUITE {0} =====' -f $suite.name)); $rawLines.Add($commandText)
    Write-Host ('===== SUITE {0} =====' -f $suite.name)
    if ($ReportPath) {
        $progressPath = [IO.Path]::ChangeExtension([IO.Path]::GetFullPath($ReportPath), '.progress.json')
        Write-AihAtomicJson -Path $progressPath -Depth 8 -Value @{
            currentSuite = $suite.name; currentStartedAtUtc = $suiteStarted.ToString('o')
            completed = @($suiteResults); expected = $suites.Count
        }
    }
    # A05H H4: optional per-suite process environment (e.g. the CCV2 live-host
    # release gate). Applies process-scoped only and restores every variable
    # afterwards; suites without 'env' behave exactly as before.
    $suiteEnvPrior = @{}
    if ($verificationScope -eq 'research-only-active-algorithms') {
        $suiteEnvPrior['AIH_TEST_PWSH'] = [System.Environment]::GetEnvironmentVariable('AIH_TEST_PWSH')
        [System.Environment]::SetEnvironmentVariable('AIH_TEST_PWSH', [string]$powershell)
    }
    if ($suite.Contains('env') -and $suite.env -is [System.Collections.IDictionary]) {
        foreach ($envName in @($suite.env.Keys)) {
            $suiteEnvPrior[$envName] = [System.Environment]::GetEnvironmentVariable([string]$envName)
            [System.Environment]::SetEnvironmentVariable([string]$envName, [string]$suite.env[$envName])
        }
    }
    $savedPreference = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
    try {
        $application = Get-Command -Name $executable -CommandType Application -ErrorAction Stop
        $watchdog = Join-Path $PSScriptRoot 'Test-SuiteProcess.cjs'
        $timeout = if ((Test-AihIsWindows) -and $suite.name -eq 'DeepSeekRequestBoundaryHost' -and -not $PSBoundParameters.ContainsKey('SuiteTimeoutSeconds')) {
            # The hosted Windows trace shows repeated 20-second intervals between case results.
            # Keep a finite budget for the full real-host matrix.
            1500
        } elseif ($suite.name -eq 'StartupProviderIsolation') { [Math]::Min(150, $SuiteTimeoutSeconds) } else { $SuiteTimeoutSeconds }
        $output = @(& $researchNode $watchdog $timeout $application.Source @arguments 2>&1 | ForEach-Object {
            $line = [string]$_
            Write-Host $line
            $rawLines.Add($line)
            $line
        })
        $suiteExitCode = $LASTEXITCODE
        if ($output -cmatch '^NEXUS HARNESS PROCESS INCOMPLETE: ') { $suiteExitCode = $null }
    } catch {
        $output = @([string]$_)
        Write-Host $output[0]
        $rawLines.Add($output[0])
        $suiteExitCode = $null
    }
    finally { $ErrorActionPreference = $savedPreference }
    foreach ($envName in @($suiteEnvPrior.Keys)) {
        [System.Environment]::SetEnvironmentVariable([string]$envName, $suiteEnvPrior[$envName])
    }
    $suiteFinished = [DateTime]::UtcNow
    $outcome = Get-AihHarnessSuiteOutcome -Lines $output -ExitCode $suiteExitCode -CompletionMarker $suite['completionMarker']
    $suiteResults.Add([ordered]@{name=$suite.name;verificationScope=$verificationScope;command=$commandText;script=$suite.script.Replace('\','/');startedAtUtc=$suiteStarted.ToString('o');finishedAtUtc=$suiteFinished.ToString('o');durationMs=[Math]::Max(0,[int64]($suiteFinished-$suiteStarted).TotalMilliseconds);exitCode=$suiteExitCode;passed=$outcome.passed;failed=$outcome.failed;result=$outcome.result;skipEvidence=$outcome.skipEvidence;completionVerified=$outcome.completionVerified})
    $rawLines.Add(('===== RESULT {0}: {1} (exit {2}) =====' -f $suite.name, $outcome.result, $suiteExitCode))
    # Legacy optional skips remain nonfatal locally. CI requires every selected
    # row to pass, and an explicitly required completion marker is always fatal.
    if ($outcome.result -in @('FAIL','INCOMPLETE') -or ($outcome.result -eq 'SKIP' -and $suite['completionMarker'])) {
        if ($harnessExitCode -eq 0) { $harnessExitCode = if ($suiteExitCode) { $suiteExitCode } else { 1 } }
        if (-not $ContinueOnFailure) { break }
    }
}

if ($ContinueOnFailure) {
    $failedSuites = @($suiteResults | Where-Object { $_.result -ne 'PASS' })
    if ($failedSuites.Count -gt 0) {
        Write-Host ('AUDIT FAILURES ({0}): {1}' -f $failedSuites.Count, (($failedSuites | ForEach-Object { '{0} (exit={1})' -f $_.name, $_.exitCode }) -join ', '))
    } else {
        Write-Host 'AUDIT FAILURES: none (all suites passed)'
    }
}

if ($suiteResults.Count -lt $suites.Count) {
    foreach ($suite in $suites[$suiteResults.Count..($suites.Count-1)]) {
        $suiteResults.Add([ordered]@{name=$suite.name;command=$null;script=$suite.script.Replace('\','/');startedAtUtc=$null;finishedAtUtc=$null;durationMs=$null;exitCode=$null;passed=$null;failed=$null;result='NOT_RUN'})
    }
}
$finished = [DateTime]::UtcNow
$rawLogPath = if ([string]::IsNullOrWhiteSpace($ReportPath)) { $null } else { [IO.Path]::ChangeExtension([IO.Path]::GetFullPath($ReportPath), '.log') }
$report = New-AihHarnessReport -StartedAtUtc $started -FinishedAtUtc $finished -ExitCode $harnessExitCode -Suites @($suiteResults) -RawLogPath $rawLogPath
$report['ccv2DurableProductionStatus'] = 'DISABLED_UNSAFE_FENCING_UNRESOLVED'
if (-not [string]::IsNullOrWhiteSpace($ReportPath)) {
    try {
        $artifacts = Write-AihHarnessArtifacts -ReportPath $ReportPath -Report $report -RawLog (($rawLines -join [Environment]::NewLine)+[Environment]::NewLine)
        Write-Host ('HARNESS REPORT: '+$artifacts.reportPath); Write-Host ('HARNESS RAW LOG: '+$artifacts.rawLogPath)
    } catch { Write-Error ('Requested harness report could not be produced: '+$_.Exception.Message); if($harnessExitCode-eq 0){$harnessExitCode=1} }
}
Write-Host ('HARNESS RESULT: {0} | PASS {1} | FAIL {2} | suites {3} | {4} ms' -f $(if($harnessExitCode-eq 0){'PASS'}else{'FAIL'}),$report.totalPassed,$report.totalFailed,$report.suiteCount,$report.durationMs)
exit $harnessExitCode
