//! TLS settings. Every connection is TLS 1.3 with the certificate checked.

use rustls::pki_types::{pem::PemObject, CertificateDer};
use rustls::{ClientConfig, ConfigBuilder, RootCertStore, WantsVerifier};
use rustls_platform_verifier::BuilderVerifierExt;
use std::sync::Arc;

pub type Tls = Arc<ClientConfig>;

fn say(e: impl std::fmt::Display) -> String {
    format!("TLS setup: {e}")
}

fn builder() -> Result<ConfigBuilder<ClientConfig, WantsVerifier>, String> {
    ClientConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
        .with_protocol_versions(&[&rustls::version::TLS13])
        .map_err(say)
}

fn finished(mut config: ClientConfig) -> Tls {
    // Nothing reconnects often enough to be worth keeping sessions.
    config.resumption = rustls::client::Resumption::disabled();
    Arc::new(config)
}

/// The edge has certificates from Cloudflare's own authority, so only that one is trusted for it.
pub fn edge() -> Result<Tls, String> {
    let mut roots = RootCertStore::empty();
    for cert in CertificateDer::pem_slice_iter(include_bytes!("../certs/cloudflare_origin_ca.pem")) {
        roots.add(cert.map_err(say)?).map_err(say)?;
    }
    Ok(finished(builder()?.with_root_certificates(roots).with_no_client_auth()))
}

/// For the public API: the roots the system lists.
pub fn listed_roots() -> Result<Tls, String> {
    let mut roots = RootCertStore::empty();
    roots.add_parsable_certificates(rustls_native_certs::load_native_certs().certs);
    Ok(finished(builder()?.with_root_certificates(roots).with_no_client_auth()))
}

/// For the public API: the system does the checking itself.
pub fn system_verifier() -> Result<Tls, String> {
    Ok(finished(builder()?.with_platform_verifier().map_err(say)?.with_no_client_auth()))
}
