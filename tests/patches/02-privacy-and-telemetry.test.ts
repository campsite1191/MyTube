import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { getFileDiff, hasAddedLineContaining, hasRemovedLineContaining, loadPatch } from '../helpers/patch-parser.ts';

const PATCH_NAME = '02-privacy-and-telemetry.patch';

describe(PATCH_NAME, () => {
  test('owns exactly the 9 Crashpad, UMA, H5vccMetrics, and AdvertisingId files', () => {
    const patch = loadPatch(PATCH_NAME);
    assert.deepEqual([...patch.files.keys()].sort(), [
      'cobalt/android/apk/app/src/main/java/dev/cobalt/coat/AdvertisingId.java',
      'cobalt/app/cobalt_main_delegate.cc',
      'cobalt/browser/cobalt_browser_main_parts.cc',
      'cobalt/browser/h5vcc_metrics/h5vcc_metrics_impl.cc',
      'cobalt/browser/metrics/cobalt_enabled_state_provider.cc',
      'cobalt/browser/metrics/cobalt_metrics_log_uploader.cc',
      'cobalt/browser/metrics/cobalt_metrics_log_uploader.h',
      'cobalt/browser/metrics/cobalt_metrics_service_client.cc',
      'cobalt/browser/metrics/cobalt_metrics_service_client.h',
    ]);
  });

  test('[CP-02-01] stubs AdvertisingId.java with empty ID, limitAdTracking=true, and zero GMS/executor queries', () => {
    const adId = getFileDiff(
      loadPatch(PATCH_NAME),
      'cobalt/android/apk/app/src/main/java/dev/cobalt/coat/AdvertisingId.java'
    );
    assert.equal(hasRemovedLineContaining(adId, 'AdvertisingIdClient.getAdvertisingIdInfo'), true);
    assert.equal(hasRemovedLineContaining(adId, 'Executors.newSingleThreadExecutor'), true);
    assert.equal(hasAddedLineContaining(adId, 'return "";'), true);
    assert.equal(hasAddedLineContaining(adId, 'return true;'), true);
  });

  test('[CP-02-02] removes Crashpad setup entirely and keeps upload consent off', () => {
    const delegate = getFileDiff(loadPatch(PATCH_NAME), 'cobalt/app/cobalt_main_delegate.cc');
    // No flag to flip and no dead branch: the whole Crashpad initialization,
    // the native-stability reader it fed, and the includes only they needed go.
    assert.equal(hasRemovedLineContaining(delegate, 'const bool initialize_crashpad = true;'), true);
    assert.equal(hasRemovedLineContaining(delegate, 'const bool initialize_crashpad = false;'), false);
    assert.equal(hasAddedLineContaining(delegate, 'initialize_crashpad'), false);
    assert.equal(hasRemovedLineContaining(delegate, 'crash_reporter::InitializeCrashpad('), true);
    assert.equal(hasRemovedLineContaining(delegate, 'CobaltCrashReporterClient::Create();'), true);
    assert.equal(hasRemovedLineContaining(delegate, 'ReadNativeStabilityReports'), true);
    assert.equal(hasRemovedLineContaining(delegate, 'crash_reporter::SetUploadConsent(true);'), true);
    assert.equal(hasAddedLineContaining(delegate, 'crash_reporter::SetUploadConsent(false);'), true);
  });

  test('[CP-02-03] disables MetricsService upload permissions and hardcodes IsConsentGiven() to false', () => {
    const patch = loadPatch(PATCH_NAME);
    const mainParts = getFileDiff(patch, 'cobalt/browser/cobalt_browser_main_parts.cc');
    assert.equal(hasRemovedLineContaining(mainParts, '->UpdateUploadPermissions(true);'), true);
    assert.equal(hasAddedLineContaining(mainParts, '->UpdateUploadPermissions(false);'), true);

    const consent = getFileDiff(patch, 'cobalt/browser/metrics/cobalt_enabled_state_provider.cc');
    assert.equal(hasRemovedLineContaining(consent, 'IsMetricsReportingForceEnabled()'), true);
    assert.equal(hasAddedLineContaining(consent, 'return false;'), true);
  });

  test('[CP-02-04] neutralizes H5vccMetricsImpl Mojo methods so web JS cannot re-enable UMA', () => {
    const h5vcc = getFileDiff(loadPatch(PATCH_NAME), 'cobalt/browser/h5vcc_metrics/h5vcc_metrics_impl.cc');
    assert.equal(
      hasRemovedLineContaining(h5vcc, 'global_features->metrics_services_manager()->UpdateUploadPermissions(true);'),
      true
    );
    assert.equal(hasAddedLineContaining(h5vcc, '(void)listener;'), true);
    assert.equal(hasAddedLineContaining(h5vcc, '(void)enable;'), true);
    assert.equal(hasAddedLineContaining(h5vcc, 'std::move(callback).Run(std::string());'), true);
  });

  test('[CP-02-05] short-circuits UMA log uploader, stops CPU/memory polling timers, and clears UMA server URLs', () => {
    const patch = loadPatch(PATCH_NAME);
    const uploader = getFileDiff(patch, 'cobalt/browser/metrics/cobalt_metrics_log_uploader.cc');
    assert.equal(hasRemovedLineContaining(uploader, 'metrics_listener_->OnMetrics('), true);
    assert.equal(hasAddedLineContaining(uploader, '(void)service_type_;'), true);

    const client = getFileDiff(patch, 'cobalt/browser/metrics/cobalt_metrics_service_client.cc');
    assert.equal(hasRemovedLineContaining(client, 'StartIdleRefreshTimer();'), true);
    assert.equal(hasRemovedLineContaining(client, 'StartMemoryMetricsLogger();'), true);
    assert.equal(hasRemovedLineContaining(client, 'StartCpuMetricsLogger();'), true);
    assert.equal(hasRemovedLineContaining(client, 'return GURL("https://youtube.com/tv/uma");'), true);
    assert.equal(hasAddedLineContaining(client, 'return GURL();'), true);
    // The FileMetricsProvider periodic reader is never registered: stability
    // metrics files are never read back once uploads are off.
    assert.equal(hasRemovedLineContaining(client, 'features::kCobaltStabilityMetricsDeduplication)) {'), true);
    assert.equal(hasAddedLineContaining(client, 'FileMetricsProvider periodic reader is never registered'), true);
    assert.equal(hasRemovedLineContaining(client, 'metrics_service_->RegisterMetricsProvider('), true);
    // The periodic start methods are deleted outright, not stubbed, and the
    // metrics listener is dropped at the service-client boundary.
    assert.equal(
      hasRemovedLineContaining(client, 'void CobaltMetricsServiceClient::StartMemoryMetricsLogger() {'),
      true
    );
    assert.equal(hasRemovedLineContaining(client, 'void CobaltMetricsServiceClient::StartCpuMetricsLogger() {'), true);
    assert.equal(hasRemovedLineContaining(client, 'void CobaltMetricsServiceClient::StartIdleRefreshTimer() {'), true);
    assert.equal(hasAddedLineContaining(client, '(void)listener;'), true);
    assert.equal(hasRemovedLineContaining(uploader, 'void CobaltMetricsLogUploader::SetMetricsListener('), true);
    const clientHeader = getFileDiff(patch, 'cobalt/browser/metrics/cobalt_metrics_service_client.h');
    assert.equal(hasRemovedLineContaining(clientHeader, 'void StartIdleRefreshTimer();'), true);
    assert.equal(hasRemovedLineContaining(clientHeader, 'idle_refresh_timer_'), true);
    const uploaderHeader = getFileDiff(patch, 'cobalt/browser/metrics/cobalt_metrics_log_uploader.h');
    assert.equal(hasRemovedLineContaining(uploaderHeader, 'metrics_listener_'), true);
    assert.equal(hasRemovedLineContaining(client, 'FilterBrowserMetricsFiles'), true);
    assert.equal(
      hasRemovedLineContaining(client, 'void CobaltMetricsServiceClient::OnApplicationNotIdleInternal() {'),
      true
    );
    assert.equal(hasRemovedLineContaining(clientHeader, 'kMinIdleRefreshInterval'), true);
  });
});
