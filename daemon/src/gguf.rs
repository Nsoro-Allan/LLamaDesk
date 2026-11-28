//! Minimal GGUF header reader: pulls out the few metadata keys needed to size and describe a model
//! without loading any tensors. Supports GGUF v2/v3 (little endian).
use std::collections::HashMap;
use std::fs::File;
use std::io::{self, BufReader, Read, Seek};
use std::path::Path;

#[derive(Debug, Clone, Default)]
pub struct GgufMeta {
    pub arch: String,
    pub size_label: Option<String>,
    pub file_type: Option<u32>,
    pub context_length: u64,
    pub block_count: u64,
    pub embedding_length: u64,
    pub head_count: u64,
    pub head_count_kv: u64,
    pub has_think_template: bool,
}

enum Val {
    U(u64),
    F(f64),
    S(String),
    Skipped,
}

/// A reader that can cheaply skip forward (BufReader::seek_relative keeps its buffer, which matters
/// because tokenizer arrays contain hundreds of thousands of tiny strings).
pub trait Src: Read {
    fn skip(&mut self, n: u64) -> io::Result<()>;
}
impl<R: Read + Seek> Src for BufReader<R> {
    fn skip(&mut self, n: u64) -> io::Result<()> {
        self.seek_relative(n as i64)
    }
}
impl Src for io::Cursor<Vec<u8>> {
    fn skip(&mut self, n: u64) -> io::Result<()> {
        let p = self.position();
        self.set_position(p + n);
        Ok(())
    }
}

fn bad(msg: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, msg.to_string())
}
fn read_n<R: Read, const N: usize>(r: &mut R) -> io::Result<[u8; N]> {
    let mut b = [0u8; N];
    r.read_exact(&mut b)?;
    Ok(b)
}
fn rd_u32<R: Read>(r: &mut R) -> io::Result<u32> {
    Ok(u32::from_le_bytes(read_n::<R, 4>(r)?))
}
fn rd_u64<R: Read>(r: &mut R) -> io::Result<u64> {
    Ok(u64::from_le_bytes(read_n::<R, 8>(r)?))
}

/// Reads a length-prefixed string. Strings longer than `cap` are skipped and reported as None.
fn read_string<R: Src>(r: &mut R, cap: u64) -> io::Result<Option<String>> {
    let len = rd_u64(r)?;
    if len > cap {
        r.skip(len)?;
        return Ok(None);
    }
    let mut buf = vec![0u8; len as usize];
    r.read_exact(&mut buf)?;
    Ok(Some(String::from_utf8_lossy(&buf).to_string()))
}

fn scalar_size(ty: u32) -> Option<u64> {
    match ty {
        0 | 1 | 7 => Some(1),
        2 | 3 => Some(2),
        4 | 5 | 6 => Some(4),
        10 | 11 | 12 => Some(8),
        _ => None,
    }
}

fn skip_array<R: Src>(r: &mut R) -> io::Result<()> {
    let elem = rd_u32(r)?;
    let len = rd_u64(r)?;
    if let Some(sz) = scalar_size(elem) {
        return r.skip(sz.saturating_mul(len));
    }
    if elem == 8 {
        for _ in 0..len {
            let l = rd_u64(r)?;
            r.skip(l)?;
        }
        return Ok(());
    }
    Err(bad("unsupported array element type"))
}

fn read_value<R: Src>(r: &mut R, ty: u32) -> io::Result<Val> {
    Ok(match ty {
        0 => Val::U(u8::from_le_bytes(read_n::<R, 1>(r)?) as u64),
        1 => Val::U(i8::from_le_bytes(read_n::<R, 1>(r)?).max(0) as u64),
        2 => Val::U(u16::from_le_bytes(read_n::<R, 2>(r)?) as u64),
        3 => Val::U(i16::from_le_bytes(read_n::<R, 2>(r)?).max(0) as u64),
        4 => Val::U(u32::from_le_bytes(read_n::<R, 4>(r)?) as u64),
        5 => Val::U(i32::from_le_bytes(read_n::<R, 4>(r)?).max(0) as u64),
        6 => Val::F(f32::from_le_bytes(read_n::<R, 4>(r)?) as f64),
        7 => Val::U((read_n::<R, 1>(r)?[0] != 0) as u64),
        8 => match read_string(r, 4 * 1024 * 1024)? {
            Some(s) => Val::S(s),
            None => Val::Skipped,
        },
        10 => Val::U(u64::from_le_bytes(read_n::<R, 8>(r)?)),
        11 => Val::U(i64::from_le_bytes(read_n::<R, 8>(r)?).max(0) as u64),
        12 => Val::F(f64::from_le_bytes(read_n::<R, 8>(r)?)),
        _ => return Err(bad("unknown value type")),
    })
}

fn get_u(map: &HashMap<String, Val>, key: &str) -> Option<u64> {
    match map.get(key) {
        Some(Val::U(v)) => Some(*v),
        Some(Val::F(f)) => Some(*f as u64),
        _ => None,
    }
}
fn get_s(map: &HashMap<String, Val>, key: &str) -> Option<String> {
    match map.get(key) {
        Some(Val::S(s)) => Some(s.clone()),
        _ => None,
    }
}

pub fn read_meta_from<R: Src>(r: &mut R) -> io::Result<GgufMeta> {
    let magic = read_n::<R, 4>(r)?;
    if &magic != b"GGUF" {
        return Err(bad("not a GGUF file"));
    }
    let version = rd_u32(r)?;
    if !(2..=3).contains(&version) {
        return Err(bad("unsupported GGUF version"));
    }
    let _tensor_count = rd_u64(r)?;
    let kv_count = rd_u64(r)?;
    if kv_count > 200_000 {
        return Err(bad("implausible metadata count"));
    }
    let mut map: HashMap<String, Val> = HashMap::new();
    let mut think = false;
    for _ in 0..kv_count {
        let key = match read_string(r, 4096)? {
            Some(k) => k,
            None => return Err(bad("metadata key too long")),
        };
        let ty = rd_u32(r)?;
        if ty == 9 {
            skip_array(r)?;
            continue;
        }
        let val = read_value(r, ty)?;
        if key == "tokenizer.chat_template" {
            if let Val::S(s) = &val {
                think = s.contains("<think>") || s.contains("enable_thinking");
            }
            continue;
        }
        map.insert(key, val);
    }
    let arch = get_s(&map, "general.architecture").unwrap_or_default();
    let k = |suffix: &str| get_u(&map, &format!("{}.{}", arch, suffix)).unwrap_or(0);
    Ok(GgufMeta {
        size_label: get_s(&map, "general.size_label"),
        file_type: get_u(&map, "general.file_type").map(|v| v as u32),
        context_length: k("context_length"),
        block_count: k("block_count"),
        embedding_length: k("embedding_length"),
        head_count: k("attention.head_count"),
        head_count_kv: k("attention.head_count_kv"),
        has_think_template: think,
        arch,
    })
}

pub fn read_meta(path: &Path) -> io::Result<GgufMeta> {
    let f = File::open(path)?;
    let mut r = BufReader::with_capacity(1 << 20, f);
    read_meta_from(&mut r)
}

/// Quantization name from the numeric `general.file_type` (llama_ftype).
pub fn file_type_name(ft: u32) -> Option<&'static str> {
    Some(match ft {
        0 => "F32",
        1 => "F16",
        2 => "Q4_0",
        3 => "Q4_1",
        7 => "Q8_0",
        8 => "Q5_0",
        9 => "Q5_1",
        10 => "Q2_K",
        11 => "Q3_K_S",
        12 => "Q3_K_M",
        13 => "Q3_K_L",
        14 => "Q4_K_S",
        15 => "Q4_K_M",
        16 => "Q5_K_S",
        17 => "Q5_K_M",
        18 => "Q6_K",
        19 => "IQ2_XXS",
        20 => "IQ2_XS",
        21 => "Q2_K_S",
        22 => "IQ3_XS",
        23 => "IQ3_XXS",
        24 => "IQ1_S",
        25 => "IQ4_NL",
        26 => "IQ3_S",
        27 => "IQ3_M",
        28 => "IQ2_S",
        29 => "IQ2_M",
        30 => "IQ4_XS",
        31 => "IQ1_M",
        32 => "BF16",
        _ => return None,
    })
}

/// Finds a quantization token such as Q4_K_M, IQ3_XS, UD-Q4_K_XL, F16 or BF16 inside a file name.
pub fn quant_from_name(name: &str) -> Option<String> {
    let up = name.to_uppercase();
    let tokens: Vec<&str> = up.split(|c: char| c == '-' || c == '.' || c == ' ').collect();
    for t in &tokens {
        let starts_q = t.starts_with('Q') && t.chars().nth(1).map(|c| c.is_ascii_digit()).unwrap_or(false);
        let starts_iq = t.starts_with("IQ") && t.chars().nth(2).map(|c| c.is_ascii_digit()).unwrap_or(false);
        if starts_q || starts_iq || *t == "F16" || *t == "BF16" || *t == "F32" || *t == "MXFP4" {
            // Keep a trailing size suffix split off by '-' (e.g. "UD-Q4_K_XL" is one token after the UD-, fine).
            return Some(t.to_string());
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn push_str(buf: &mut Vec<u8>, s: &str) {
        buf.extend_from_slice(&(s.len() as u64).to_le_bytes());
        buf.extend_from_slice(s.as_bytes());
    }
    fn kv_str(buf: &mut Vec<u8>, key: &str, val: &str) {
        push_str(buf, key);
        buf.extend_from_slice(&8u32.to_le_bytes());
        push_str(buf, val);
    }
    fn kv_u32(buf: &mut Vec<u8>, key: &str, v: u32) {
        push_str(buf, key);
        buf.extend_from_slice(&4u32.to_le_bytes());
        buf.extend_from_slice(&v.to_le_bytes());
    }
    fn header(kvs: u64) -> Vec<u8> {
        let mut b = Vec::new();
        b.extend_from_slice(b"GGUF");
        b.extend_from_slice(&3u32.to_le_bytes());
        b.extend_from_slice(&0u64.to_le_bytes());
        b.extend_from_slice(&kvs.to_le_bytes());
        b
    }

    #[test]
    fn parses_core_keys_and_skips_arrays() {
        let mut b = header(8);
        kv_str(&mut b, "general.architecture", "qwen3");
        kv_str(&mut b, "general.name", "Qwen3 8B");
        kv_str(&mut b, "general.size_label", "8B");
        kv_u32(&mut b, "general.file_type", 15);
        kv_u32(&mut b, "qwen3.context_length", 40960);
        kv_u32(&mut b, "qwen3.block_count", 36);
        // array of strings (tokenizer-like) must be skipped
        push_str(&mut b, "tokenizer.ggml.tokens");
        b.extend_from_slice(&9u32.to_le_bytes());
        b.extend_from_slice(&8u32.to_le_bytes());
        b.extend_from_slice(&2u64.to_le_bytes());
        push_str(&mut b, "hello");
        push_str(&mut b, "world");
        kv_str(&mut b, "tokenizer.chat_template", "{% if enable_thinking %}<think>{% endif %}");
        let m = read_meta_from(&mut io::Cursor::new(b)).unwrap();
        assert_eq!(m.arch, "qwen3");
        assert_eq!(m.block_count, 36);
        assert_eq!(m.context_length, 40960);
        assert_eq!(m.size_label.as_deref(), Some("8B"));
        assert_eq!(m.file_type.map(|f| file_type_name(f).unwrap()), Some("Q4_K_M"));
        assert!(m.has_think_template);
    }

    #[test]
    fn rejects_non_gguf() {
        let r = read_meta_from(&mut io::Cursor::new(b"NOPE1234567890123456789012".to_vec()));
        assert!(r.is_err());
    }

    #[test]
    fn quant_from_filenames() {
        assert_eq!(quant_from_name("Qwen3-8B-Q4_K_M.gguf").as_deref(), Some("Q4_K_M"));
        assert_eq!(quant_from_name("gemma-3-4b-it-IQ3_XS").as_deref(), Some("IQ3_XS"));
        assert_eq!(quant_from_name("model-f16.gguf").as_deref(), Some("F16"));
        assert_eq!(quant_from_name("plain-model"), None);
    }
}
