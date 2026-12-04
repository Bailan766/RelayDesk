use ed25519_dalek::{Signature, VerifyingKey};
use serde::Deserialize;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Manifest {
    pub schema_version: u32,
    pub version: String,
    pub platform: String,
    pub assets: Vec<Asset>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Asset {
    pub kind: String,
    pub name: String,
    pub size: u64,
    pub sha256: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Envelope {
    payload: String,
    signature: String,
}

fn hex(raw: &str) -> Result<Vec<u8>, String> {
    if raw.len() % 2 != 0 || !raw.is_ascii() {
        return Err("签名编码无效".into());
    }
    (0..raw.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&raw[i..i + 2], 16).map_err(|_| "签名编码无效".into()))
        .collect()
}

pub fn verify(raw: &[u8], public_key: &str) -> Result<Manifest, String> {
    if raw.len() > 65536 {
        return Err("更新清单超出限制".into());
    }
    let envelope: Envelope = serde_json::from_slice(raw).map_err(|_| "更新清单格式无效")?;
    let key_bytes: [u8; 32] = hex(public_key.trim())?
        .try_into()
        .map_err(|_| "更新公钥无效")?;
    let key = VerifyingKey::from_bytes(&key_bytes).map_err(|_| "更新公钥无效")?;
    let signature =
        Signature::from_slice(&hex(&envelope.signature)?).map_err(|_| "更新签名无效")?;
    key.verify_strict(envelope.payload.as_bytes(), &signature)
        .map_err(|_| "更新清单签名验证失败")?;
    let manifest: Manifest =
        serde_json::from_str(&envelope.payload).map_err(|_| "更新清单内容无效")?;
    if manifest.schema_version != 1
        || manifest.platform != "windows-x64"
        || manifest.assets.len() != 2
    {
        return Err("更新清单版本或平台不匹配".into());
    }
    for kind in ["installer", "portable"] {
        let found: Vec<_> = manifest.assets.iter().filter(|a| a.kind == kind).collect();
        if found.len() != 1 {
            return Err("更新包发行形态无效".into());
        }
        let a = found[0];
        let suffix = if kind == "installer" {
            "-setup.exe"
        } else {
            "-portable.zip"
        };
        if !a.name.ends_with(suffix)
            || a.name.contains(['/', '\\', ':'])
            || a.name.contains("..")
            || !(1024 * 1024..=160 * 1024 * 1024).contains(&a.size)
            || hex(&a.sha256)?.len() != 32
        {
            return Err("更新包名称、长度或摘要无效".into());
        }
    }
    Ok(manifest)
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signer, SigningKey};
    fn fixture(version: &str) -> (Vec<u8>, String) {
        let key = SigningKey::from_bytes(&[7; 32]);
        let payload = serde_json::json!({"schemaVersion":1,"version":version,"platform":"windows-x64","assets":[
            {"kind":"installer","name":"relaydesk-windows-x64-setup.exe","size":1048576,"sha256":"00".repeat(32)},
            {"kind":"portable","name":"relaydesk-windows-x64-portable.zip","size":1048576,"sha256":"11".repeat(32)}
        ]}).to_string();
        let signature = key
            .sign(payload.as_bytes())
            .to_bytes()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>();
        let raw = serde_json::json!({"payload":payload,"signature":signature})
            .to_string()
            .into_bytes();
        let public = key
            .verifying_key()
            .to_bytes()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        (raw, public)
    }
    #[test]
    fn accepts_publisher_signature_and_rejects_mutated_version_or_wrong_key() {
        let (raw, public) = fixture("2.0.0");
        assert_eq!(verify(&raw, &public).unwrap().version, "2.0.0");
        let mutated = String::from_utf8(raw.clone())
            .unwrap()
            .replace("2.0.0", "9.0.0");
        assert!(verify(mutated.as_bytes(), &public).is_err());
        let other = SigningKey::from_bytes(&[8; 32])
            .verifying_key()
            .to_bytes()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>();
        assert!(verify(&raw, &other).is_err());
    }
    #[test]
    fn rejects_unsigned_and_oversized_manifests() {
        let key = "00".repeat(32);
        assert!(verify(b"{}", &key).is_err());
        assert!(verify(&vec![0; 65537], &key).is_err());
        assert!(hex("奇数").is_err());
    }
}
