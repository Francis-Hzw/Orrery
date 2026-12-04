//! Current-user Windows DPAPI. Never fall back to plaintext on failure.
use base64::{engine::general_purpose::STANDARD, Engine};
const PREFIX: &str = "dpapi:v1:";

pub fn encrypted(value: &str) -> bool { value.starts_with(PREFIX) }
pub fn protect(value: &str) -> Result<String, String> {
    Ok(format!("{PREFIX}{}", STANDARD.encode(crypt(value.as_bytes(), true)?)))
}
pub fn reveal(value: &str) -> Result<String, String> {
    let Some(encoded) = value.strip_prefix(PREFIX) else { return Ok(value.into()) };
    let data = STANDARD.decode(encoded).map_err(|_| "保存的凭据格式损坏".to_string())?;
    String::from_utf8(crypt(&data, false)?).map_err(|_| "保存的凭据无法解码".into())
}

#[cfg(windows)]
fn crypt(data: &[u8], protect: bool) -> Result<Vec<u8>, String> {
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::{Foundation::LocalFree, Security::Cryptography::{CryptProtectData, CryptUnprotectData, CRYPT_INTEGER_BLOB, CRYPTPROTECT_UI_FORBIDDEN}};
    let input = CRYPT_INTEGER_BLOB { cbData: data.len().try_into().map_err(|_| "凭据过长")?, pbData: data.as_ptr() as *mut u8 };
    let mut output = CRYPT_INTEGER_BLOB { cbData: 0, pbData: null_mut() };
    let ok = unsafe {
        if protect { CryptProtectData(&input, null(), null(), null(), null(), CRYPTPROTECT_UI_FORBIDDEN, &mut output) }
        else { CryptUnprotectData(&input, null_mut(), null(), null(), null(), CRYPTPROTECT_UI_FORBIDDEN, &mut output) }
    };
    if ok == 0 { return Err("Windows 无法保护或解密凭据；请使用原 Windows 账户，或重新填写 API Key。".into()) }
    let result = unsafe { std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec() };
    unsafe { std::ptr::write_bytes(output.pbData, 0, output.cbData as usize); LocalFree(output.pbData as *mut _) };
    Ok(result)
}
#[cfg(not(windows))]
fn crypt(_: &[u8], _: bool) -> Result<Vec<u8>, String> { Err("本构建仅支持 Windows DPAPI 凭据保护".into()) }

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    #[test]
    fn roundtrip_and_tamper() {
        let cipher = protect("fixture-secret-123").unwrap();
        assert!(!cipher.contains("fixture-secret"));
        assert_eq!(reveal(&cipher).unwrap(), "fixture-secret-123");
        assert!(reveal("dpapi:v1:invalid").is_err());
        let mut bytes = STANDARD.decode(cipher.strip_prefix(PREFIX).unwrap()).unwrap();
        let n = bytes.len() - 1; bytes[n] ^= 1;
        assert!(reveal(&format!("{PREFIX}{}", STANDARD.encode(bytes))).is_err());
    }
}
