[CmdletBinding()]
param([string]$InstallRoot)

Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
if([string]::IsNullOrWhiteSpace($InstallRoot)){$InstallRoot=Split-Path -Parent $PSScriptRoot}
$InstallRoot=[IO.Path]::GetFullPath($InstallRoot)
. (Join-Path $InstallRoot 'scripts/Routing.ps1')
. (Join-Path $InstallRoot 'scripts/NexusProfiles.ps1')

$script:passed=0
function Assert-AihTrue {param([bool]$Condition,[string]$Name)if(-not$Condition){throw "FAIL: $Name"};$script:passed++;Write-Host "PASS: $Name"}
function Assert-AihEqual {param($Actual,$Expected,[string]$Name)if("$Actual"-ne"$Expected"){throw "FAIL: $Name (actual='$Actual', expected='$Expected')"};$script:passed++;Write-Host "PASS: $Name"}

function Copy-AihConfigFile {param([string]$Name,[string]$TargetRoot)New-Item -ItemType Directory -Force -Path (Join-Path $TargetRoot 'config')|Out-Null;Copy-Item -LiteralPath (Join-Path $InstallRoot "config/$Name") -Destination (Join-Path $TargetRoot "config/$Name") -Force}

$savedDsh=$env:DSH_AIH_PROFILE
$savedActive=$env:AIH_ACTIVE_PROFILE
$fixture=Join-Path ([IO.Path]::GetTempPath()) ('nexus-profiles-'+[guid]::NewGuid().ToString('N'))
try{
    $catalog=Get-AihNexusProfileCatalog (Join-Path $InstallRoot 'config/nexus-profiles.json')
    Assert-AihEqual @($catalog.profiles).Count 4 'controller plane loads four immutable top-level profile entries (Dual x2 + Muse Meta + Muse OpenCode Go)'

    $deep=Resolve-AihNexusProfile -InstallRoot $InstallRoot -ProfileId 'deepseek-codex'
    Assert-AihEqual $deep.Engine 'dual' 'DeepSeek + Codex resolves to Dual engine on controller plane'
    Assert-AihTrue ($null-ne$deep.Config.roles.primaryEngineer) 'Dual resolution delegates role configuration to Engineering Profiles'

    $glm=Resolve-AihNexusProfile -InstallRoot $InstallRoot -ProfileId 'GLM-CODEX'
    Assert-AihEqual $glm.Engine 'dual' 'GLM profile ids resolve case-insensitively'
    Assert-AihTrue ([bool]$glm.Runnable) 'existing Dual profiles remain runnable'

    $muse=Resolve-AihNexusProfile -InstallRoot $InstallRoot -ProfileId 'muse-spark-1.3-contributor'
    Assert-AihEqual $muse.Engine 'muse' 'Muse resolves to a separate agent engine on controller plane'
    Assert-AihTrue ([bool]$muse.Selectable) 'Muse is selectable'
    Assert-AihTrue ([bool]$muse.Runnable) 'Muse is runnable'
    Assert-AihTrue ($null-eq$muse.Config.PSObject.Properties['contributorProtection']) 'Muse has no Contributor Protection configuration'
    Assert-AihEqual $muse.Config.reasoning.default 'xhigh' 'Muse registry carries engine-specific reasoning metadata'

    $ocNexus=Resolve-AihNexusProfile -InstallRoot $InstallRoot -ProfileId 'muse-spark-1.3-contributor-opencode'
    Assert-AihEqual $ocNexus.Engine 'muse' 'OpenCode Go resolves to the muse engine on controller plane'
    Assert-AihTrue ([bool]$ocNexus.Selectable) 'OpenCode Go is selectable'
    Assert-AihTrue ([bool]$ocNexus.Runnable) 'OpenCode Go is runnable'
    Assert-AihEqual $ocNexus.Config.model.primary 'muse-spark-1.3-contributor-opencode' 'OpenCode Go muse profile binds the OpenCode registry entry'

    $unknown=Resolve-AihNexusProfile -InstallRoot $InstallRoot -ProfileId 'unknown-profile'
    Assert-AihTrue ($null-eq$unknown) 'unknown Nexus profile fails closed without engine fallback'

    foreach($name in @('routing-policy.json','engineering-profiles.json','model-registry.json','nexus-profiles.json','muse-profiles.json')){Copy-AihConfigFile $name $fixture}
    # no shipped preset is locked any more; the rule stays, so this fixture COPY of the policy declares one
    $lockedPolicyFile=Join-Path $fixture 'config/routing-policy.json'
    $lockedPolicy=Get-Content -Raw -Encoding UTF8 -LiteralPath $lockedPolicyFile|ConvertFrom-Json
    $lockedPreset=$lockedPolicy.presets.'aih-engineering'|ConvertTo-Json -Depth 10|ConvertFrom-Json
    $lockedPreset.profile='deepseek-codex';$lockedPreset.profileOverrideAllowed=$false
    $lockedPolicy.presets|Add-Member -NotePropertyName 'fixture-locked' -NotePropertyValue $lockedPreset
    $lockedPolicy|ConvertTo-Json -Depth 10|Set-Content -Encoding UTF8 -LiteralPath $lockedPolicyFile
    New-Item -ItemType Directory -Force -Path (Join-Path $fixture 'data')|Out-Null
    [IO.File]::WriteAllText((Join-Path $fixture 'data/nexus-settings.yaml'),"engineering-profile: glm-codex`n",[Text.UTF8Encoding]::new($false))
    $custom=[ordered]@{
        schemaVersion=1;profileId='custom';displayName='Custom';roles=[ordered]@{
            primaryEngineer=[ordered]@{model='glm-5.3-flash';reasoning='high'}
            deepEngineer=[ordered]@{model='glm-5.3-flash';reasoning='max'}
            reviewer=[ordered]@{model='gpt-5.6-sol';reasoning='medium'}
            solver=[ordered]@{model='gpt-5.6-sol';reasoning='high'}
            fallback=[ordered]@{model='glm-5.3';reasoning='max'}
        }
    }
    $custom|ConvertTo-Json -Depth 10|Set-Content -Encoding UTF8 -LiteralPath (Join-Path $fixture 'data/custom-engineering-profile.json')
    $customResolved=Resolve-AihNexusProfile -InstallRoot $fixture -ProfileId 'custom'
    Assert-AihEqual $customResolved.Engine 'dual' 'operator Custom profile is dynamically classified as Dual'

    $env:DSH_AIH_PROFILE=$null;$env:AIH_ACTIVE_PROFILE=$null
    $active=Resolve-AihActiveNexusProfile -InstallRoot $fixture -Preset 'aih-engineering'
    Assert-AihEqual $active.Id 'glm-codex' 'settings preferred profile participates in Nexus engine resolution'

    $env:AIH_ACTIVE_PROFILE='deepseek-codex'
    $active=Resolve-AihActiveNexusProfile -InstallRoot $fixture -Preset 'aih-engineering'
    Assert-AihEqual $active.Id 'deepseek-codex' 'AIH_ACTIVE_PROFILE preserves existing precedence'

    $env:DSH_AIH_PROFILE='muse-spark-1.3-contributor'
    $active=Resolve-AihActiveNexusProfile -InstallRoot $fixture -Preset 'aih-engineering'
    Assert-AihEqual $active.Engine 'muse' 'DSH_AIH_PROFILE can identify Muse without Dual fallback'
    Assert-AihTrue ([bool]$active.Runnable) 'active Muse metadata is runnable'

    $active=Resolve-AihActiveNexusProfile -InstallRoot $fixture -Preset 'fixture-locked'
    Assert-AihEqual $active.Id 'deepseek-codex' 'a locked preset remains locked against engine override'

    $env:DSH_AIH_PROFILE='does-not-exist'
    $active=Resolve-AihActiveNexusProfile -InstallRoot $fixture -Preset 'aih-engineering'
    Assert-AihTrue ($null-eq$active) 'invalid active profile fails closed instead of selecting another engine'

    # ── Phase M1 integration: the Engineering Profile editor backend is
    #    Nexus-profile-aware (GET classification + deterministic select
    #    gate) while Dual selection and the Custom workflow stay untouched.
    $stateScript=& (Join-Path $InstallRoot 'scripts/EngineeringProfile.ps1') -Action get -InstallRoot $fixture
    $editorState=$stateScript|ConvertFrom-Json
    $nexusIds=@($editorState.nexusProfiles|ForEach-Object{$_.id})
    Assert-AihTrue (($nexusIds -contains 'deepseek-codex')-and($nexusIds -contains 'glm-codex')-and($nexusIds -contains 'muse-spark-1.3-contributor')-and($nexusIds -contains 'muse-spark-1.3-contributor-opencode')-and($nexusIds -contains 'custom')) 'editor GET exposes the top-level Nexus profile catalog incl. OpenCode Go and dynamic Custom'
    $glmEntry=@($editorState.nexusProfiles|Where-Object{$_.id -eq 'glm-codex'})[0]
    Assert-AihEqual $glmEntry.engine 'dual' 'GLM + Codex is classified dual in editor state'
    Assert-AihTrue ([bool]$glmEntry.selectable) 'GLM + Codex stays selectable in editor state'
    Assert-AihEqual $glmEntry.roles.primaryEngineer.model 'glm-5.3-flash' 'Dual entries keep delegating role bindings to Engineering Profiles'
    Assert-AihTrue ($null-eq$glmEntry.muse) 'Dual entries carry no Muse metadata'
    $customEntry=@($editorState.nexusProfiles|Where-Object{$_.id -eq 'custom'})[0]
    Assert-AihEqual $customEntry.engine 'dual' 'operator Custom profile is classified dual in editor state'
    Assert-AihEqual $customEntry.builtin $false 'dynamic Custom entry is marked non-builtin'
    $museEntry=@($editorState.nexusProfiles|Where-Object{$_.id -eq 'muse-spark-1.3-contributor'})[0]
    Assert-AihEqual $museEntry.engine 'muse' 'Muse Spark 1.3 is classified muse in editor state'
    Assert-AihTrue ([bool]$museEntry.selectable) 'Muse is selectable in editor state'
    Assert-AihTrue ([bool]$museEntry.runnable) 'Muse is runnable in editor state'
    Assert-AihEqual $museEntry.availability 'ready' 'Muse availability=ready in editor state'
    Assert-AihTrue ($null-eq$museEntry.roles) 'Muse entry is NOT coerced into Dual roles'
    Assert-AihEqual $museEntry.muse.reasoning.default 'xhigh' 'Muse metadata exposes reasoning.default=xhigh'
    Assert-AihEqual $museEntry.muse.reasoning.escalation 'xhigh' 'Muse metadata exposes reasoning.escalation=xhigh (the Contributor ceiling, not the Standard-only max)'
    Assert-AihEqual $museEntry.muse.subagents.enabled $false 'Muse metadata exposes subagents.enabled=false'
    Assert-AihEqual $museEntry.muse.review.independent $false 'Muse metadata exposes review.independent=false'
    Assert-AihTrue ($null-eq$museEntry.muse.PSObject.Properties['contributorProtection']) 'Muse metadata contains no Contributor Protection configuration'
    Assert-AihEqual $museEntry.muse.status 'ready' 'Muse metadata exposes status=ready'

    # Muse selection is now accepted through the same profile editor contract.
    $museSelectRaw=& (Join-Path $InstallRoot 'scripts/EngineeringProfile.ps1') -Action select -InstallRoot $fixture -ProfileId 'muse-spark-1.3-contributor'
    $museSelect=$museSelectRaw|ConvertFrom-Json
    Assert-AihEqual $museSelect.ok $true 'select Muse succeeds'
    Assert-AihEqual $museSelect.profileId 'muse-spark-1.3-contributor' 'select Muse reports the persisted user-facing Profile preference'
    $settingsAfterMuseSelect=Get-Content -Raw (Join-Path $fixture 'data/nexus-settings.yaml')
    Assert-AihTrue ([regex]::IsMatch($settingsAfterMuseSelect,'(?m)^engineering-profile:\s*muse-spark-1\.3-contributor')) 'Muse selection writes the settings key'

    # Unknown ids still fail closed (unchanged Dual-era behavior)
    $threw=$false
    try{& (Join-Path $InstallRoot 'scripts/EngineeringProfile.ps1') -Action select -InstallRoot $fixture -ProfileId 'bogus-profile'|Out-Null}catch{$threw=$true}
    Assert-AihTrue $threw 'select of an unknown profile still fails closed'

    # Dual built-ins remain selectable through the same Nexus gate
    $dualSelectRaw=& (Join-Path $InstallRoot 'scripts/EngineeringProfile.ps1') -Action select -InstallRoot $fixture -ProfileId 'deepseek-codex'
    $dualSelect=$dualSelectRaw|ConvertFrom-Json
    Assert-AihTrue ([bool]$dualSelect.ok -and $dualSelect.profileId -eq 'deepseek-codex') 'Dual built-ins remain selectable'
    $settingsAfterDualSelect=Get-Content -Raw (Join-Path $fixture 'data/nexus-settings.yaml')
    Assert-AihTrue ([regex]::IsMatch($settingsAfterDualSelect,'(?m)^engineering-profile:\s*deepseek-codex')) 'Dual selection still writes the settings key'

    # save-custom workflow unchanged: role-based, engine dual, never touching Muse
    $customPayloadPath=Join-Path $fixture 'custom-payload.json'
    @{roles=[ordered]@{
        primaryEngineer=[ordered]@{model='glm-5.3-flash';reasoning='high'}
        deepEngineer=[ordered]@{model='glm-5.3-flash';reasoning='max'}
        reviewer=[ordered]@{model='gpt-5.6-sol';reasoning='medium'}
        solver=[ordered]@{model='gpt-5.6-sol';reasoning='high'}
        fallback=[ordered]@{model='glm-5.3';reasoning='max'}
    }}|ConvertTo-Json -Depth 10|Set-Content -Encoding UTF8 -LiteralPath $customPayloadPath
    $savedCustomRaw=& (Join-Path $InstallRoot 'scripts/EngineeringProfile.ps1') -Action save-custom -InstallRoot $fixture -PayloadFile $customPayloadPath
    $savedCustom=$savedCustomRaw|ConvertFrom-Json
    Assert-AihTrue ($null-ne$savedCustom.roles -and $savedCustom.roles.primaryEngineer.model -eq 'glm-5.3-flash') 'save-custom still persists operator role bindings'
    $settingsAfterCustomSave=Get-Content -Raw (Join-Path $fixture 'data/nexus-settings.yaml')
    Assert-AihTrue ([regex]::IsMatch($settingsAfterCustomSave,'(?m)^engineering-profile:\s*custom')) 'save-custom still sets the preferred profile to custom'
    $stateScript2=& (Join-Path $InstallRoot 'scripts/EngineeringProfile.ps1') -Action get -InstallRoot $fixture
    $editorState2=$stateScript2|ConvertFrom-Json
    $customEntry2=@($editorState2.nexusProfiles|Where-Object{$_.id -eq 'custom'})[0]
    $museEntry2=@($editorState2.nexusProfiles|Where-Object{$_.id -eq 'muse-spark-1.3-contributor'})[0]
    Assert-AihEqual $customEntry2.engine 'dual' 'saved Custom profile remains engine dual (Muse is never rewritten into Custom)'
    Assert-AihTrue ([bool]$museEntry2.selectable) 'save-custom leaves Muse selectable'
    Assert-AihEqual $museEntry2.availability 'ready' 'save-custom leaves Muse availability=ready'

    # ── Phase M1.1: selection gating is selectable-ONLY (fixture catalog
    #    override — the production Muse availability flags are NOT touched) ──
    $selFixture=Join-Path ([IO.Path]::GetTempPath()) ('nexus-profiles-selmuse-'+[guid]::NewGuid().ToString('N'))
    try{
        New-Item -ItemType Directory -Force -Path (Join-Path $selFixture 'config')|Out-Null
        New-Item -ItemType Directory -Force -Path (Join-Path $selFixture 'data')|Out-Null
        foreach($name in @('routing-policy.json','engineering-profiles.json','model-registry.json','muse-profiles.json')){Copy-AihConfigFile $name $selFixture}
        $selCatalog=Get-Content -Raw (Join-Path $InstallRoot 'config/nexus-profiles.json')|ConvertFrom-Json
        $selMuseCatalogEntry=@($selCatalog.profiles|Where-Object{$_.id -eq 'muse-spark-1.3-contributor'})[0]
        $selMuseCatalogEntry.selectable=$true
        $selMuseCatalogEntry.runnable=$false
        $selCatalog|ConvertTo-Json -Depth 10|Set-Content -Encoding UTF8 -LiteralPath (Join-Path $selFixture 'config/nexus-profiles.json')
        [IO.File]::WriteAllText((Join-Path $selFixture 'data/nexus-settings.yaml'),"engineering-profile: glm-codex`n",[Text.UTF8Encoding]::new($false))

        $selRaw=& (Join-Path $InstallRoot 'scripts/EngineeringProfile.ps1') -Action select -InstallRoot $selFixture -ProfileId 'muse-spark-1.3-contributor'
        $selResult=$selRaw|ConvertFrom-Json
        Assert-AihTrue ([bool]$selResult.ok -and $selResult.profileId -eq 'muse-spark-1.3-contributor') 'hypothetical selectable Muse is NOT rejected for being Muse (selectable-only gate)'
        $selSettingsText=Get-Content -Raw (Join-Path $selFixture 'data/nexus-settings.yaml')
        Assert-AihTrue ([regex]::IsMatch($selSettingsText,'(?m)^engineering-profile:\s*muse-spark-1\.3')) 'selectable Muse selection writes the preferred profile key'
        $selStateRaw=& (Join-Path $InstallRoot 'scripts/EngineeringProfile.ps1') -Action get -InstallRoot $selFixture
        $selState=$selStateRaw|ConvertFrom-Json
        $selMuseEntry=@($selState.nexusProfiles|Where-Object{$_.id -eq 'muse-spark-1.3-contributor'})[0]
        Assert-AihEqual $selMuseEntry.engine 'muse' 'selectable hypothetical stays engine=muse'
        Assert-AihEqual $selMuseEntry.selectable $true 'editor state exposes the selectable Muse (engine never forces selectable=false)'
        Assert-AihEqual $selMuseEntry.runnable $false 'runnable stays independent of selectable'
        Assert-AihEqual $selState.preferredProfile.id 'muse-spark-1.3-contributor' 'preferred Muse profile initializes from the Nexus catalog'
        $selBackRaw=& (Join-Path $InstallRoot 'scripts/EngineeringProfile.ps1') -Action select -InstallRoot $selFixture -ProfileId 'glm-codex'
        $selBackResult=$selBackRaw|ConvertFrom-Json
        Assert-AihTrue ([bool]$selBackResult.ok) 'Dual profiles remain selectable after Muse preference work'
    }finally{if(Test-Path -LiteralPath $selFixture){Remove-Item -LiteralPath $selFixture -Recurse -Force}}

    # Production Muse remains selectable after exercising fixture overrides.
    $prodSelectRaw=& (Join-Path $InstallRoot 'scripts/EngineeringProfile.ps1') -Action select -InstallRoot $fixture -ProfileId 'muse-spark-1.3-contributor'
    $prodSelect=$prodSelectRaw|ConvertFrom-Json
    Assert-AihEqual $prodSelect.ok $true 'production Muse selection remains available'

    # ── Phase M1.1: resolver parity — a missing Muse registry skips ONLY the
    #    Muse entry (never a partially-resolved muse:null entry) ──
    $nomuseFixture=Join-Path ([IO.Path]::GetTempPath()) ('nexus-profiles-nomuse-'+[guid]::NewGuid().ToString('N'))
    try{
        New-Item -ItemType Directory -Force -Path (Join-Path $nomuseFixture 'config')|Out-Null
        New-Item -ItemType Directory -Force -Path (Join-Path $nomuseFixture 'data')|Out-Null
        foreach($name in @('routing-policy.json','engineering-profiles.json','model-registry.json','nexus-profiles.json')){Copy-AihConfigFile $name $nomuseFixture}
        [IO.File]::WriteAllText((Join-Path $nomuseFixture 'data/nexus-settings.yaml'),"engineering-profile: glm-codex`n",[Text.UTF8Encoding]::new($false))
        $nomuseStateRaw=& (Join-Path $InstallRoot 'scripts/EngineeringProfile.ps1') -Action get -InstallRoot $nomuseFixture
        $nomuseState=$nomuseStateRaw|ConvertFrom-Json
        Assert-AihTrue (@($nomuseState.nexusProfiles|Where-Object{$_.id -eq 'muse-spark-1.3-contributor'}).Count -eq 0) 'missing Muse registry leaves the Muse entry unresolved (omitted, not muse:null)'
        Assert-AihTrue (@($nomuseState.nexusProfiles|Where-Object{$_.engine -eq 'dual'}).Count -ge 2) 'Dual entries survive a missing Muse registry (PS/JS parity)'
    }finally{if(Test-Path -LiteralPath $nomuseFixture){Remove-Item -LiteralPath $nomuseFixture -Recurse -Force}}

    # ── Phase M1.2: current backend must fail closed when the authoritative
    #    Nexus catalog itself is missing or corrupt. Known Dual ids must NOT
    #    fall back to the legacy Engineering Profiles registry. ──
    $missingCatalogFixture=Join-Path ([IO.Path]::GetTempPath()) ('nexus-profiles-missingcat-'+[guid]::NewGuid().ToString('N'))
    try{
        New-Item -ItemType Directory -Force -Path (Join-Path $missingCatalogFixture 'config')|Out-Null
        New-Item -ItemType Directory -Force -Path (Join-Path $missingCatalogFixture 'data')|Out-Null
        foreach($name in @('routing-policy.json','engineering-profiles.json','model-registry.json','muse-profiles.json')){Copy-AihConfigFile $name $missingCatalogFixture}
        [IO.File]::WriteAllText((Join-Path $missingCatalogFixture 'data/nexus-settings.yaml'),"engineering-profile: glm-codex`n",[Text.UTF8Encoding]::new($false))
        $missingBefore=Get-Content -Raw (Join-Path $missingCatalogFixture 'data/nexus-settings.yaml')
        $missingRaw=& (Join-Path $InstallRoot 'scripts/EngineeringProfile.ps1') -Action select -InstallRoot $missingCatalogFixture -ProfileId 'deepseek-codex'
        $missingResult=$missingRaw|ConvertFrom-Json
        Assert-AihEqual $missingResult.error 'nexus-profile-catalog-unavailable' 'missing Nexus catalog rejects selection of a known Dual profile'
        Assert-AihTrue ((Get-Content -Raw (Join-Path $missingCatalogFixture 'data/nexus-settings.yaml')) -eq $missingBefore) 'missing Nexus catalog rejection leaves settings unchanged'
    }finally{if(Test-Path -LiteralPath $missingCatalogFixture){Remove-Item -LiteralPath $missingCatalogFixture -Recurse -Force}}

    $corruptCatalogFixture=Join-Path ([IO.Path]::GetTempPath()) ('nexus-profiles-corruptcat-'+[guid]::NewGuid().ToString('N'))
    try{
        New-Item -ItemType Directory -Force -Path (Join-Path $corruptCatalogFixture 'config')|Out-Null
        New-Item -ItemType Directory -Force -Path (Join-Path $corruptCatalogFixture 'data')|Out-Null
        foreach($name in @('routing-policy.json','engineering-profiles.json','model-registry.json','muse-profiles.json')){Copy-AihConfigFile $name $corruptCatalogFixture}
        @{schemaVersion=999;profiles=@()}|ConvertTo-Json -Depth 5|Set-Content -Encoding UTF8 -LiteralPath (Join-Path $corruptCatalogFixture 'config/nexus-profiles.json')
        [IO.File]::WriteAllText((Join-Path $corruptCatalogFixture 'data/nexus-settings.yaml'),"engineering-profile: glm-codex`n",[Text.UTF8Encoding]::new($false))
        $corruptBefore=Get-Content -Raw (Join-Path $corruptCatalogFixture 'data/nexus-settings.yaml')
        $corruptRaw=& (Join-Path $InstallRoot 'scripts/EngineeringProfile.ps1') -Action select -InstallRoot $corruptCatalogFixture -ProfileId 'deepseek-codex'
        $corruptResult=$corruptRaw|ConvertFrom-Json
        Assert-AihEqual $corruptResult.error 'nexus-profile-catalog-unavailable' 'corrupt Nexus catalog rejects selection of a known Dual profile'
        Assert-AihTrue ((Get-Content -Raw (Join-Path $corruptCatalogFixture 'data/nexus-settings.yaml')) -eq $corruptBefore) 'corrupt Nexus catalog rejection leaves settings unchanged'
    }finally{if(Test-Path -LiteralPath $corruptCatalogFixture){Remove-Item -LiteralPath $corruptCatalogFixture -Recurse -Force}}

    Write-Host "Nexus controller profile foundation tests passed: $script:passed"
}finally{
    $env:DSH_AIH_PROFILE=$savedDsh
    $env:AIH_ACTIVE_PROFILE=$savedActive
    if(Test-Path -LiteralPath $fixture){Remove-Item -LiteralPath $fixture -Recurse -Force}
}
