//! The skills `inkledger mcp` offers (src-tauri/skills): how to read the code, work with issues and time, and
//! save plans. Served as MCP's Skills extension describes (io.modelcontextprotocol/skills), to an agent that
//! speaks the protocol of 2026-07-28; what matters most is in the server's instructions too (mcp.rs), for the
//! ones that don't.
use serde_json::{json, Map, Value};

const TEXTS: &[(&str, &str)] = &[
    ("read-code", include_str!("../skills/read-code/SKILL.md")),
    ("issues-and-time", include_str!("../skills/issues-and-time/SKILL.md")),
    ("plans", include_str!("../skills/plans/SKILL.md")),
];

/// The one about the server's repositories: not there while there are none.
const CODE: &str = "read-code";

fn uri(name: &str) -> String {
    format!("skill://{name}/SKILL.md")
}

fn offered(code: bool) -> impl Iterator<Item = (&'static str, &'static str)> {
    TEXTS.iter().copied().filter(move |(name, _)| code || *name != CODE)
}

fn find(at: &str, code: bool) -> Option<(&'static str, &'static str)> {
    offered(code).find(|(name, _)| uri(name) == at)
}

/// The lines between the two "---": one `key: value` each, plain text (no YAML beyond that is used here).
fn frontmatter(text: &str) -> Map<String, Value> {
    let lines = text.lines().skip(1).take_while(|l| *l != "---");
    lines.filter_map(|l| l.split_once(": ")).map(|(k, v)| (k.to_string(), Value::from(v))).collect()
}

fn entry(name: &str, text: &str) -> Value {
    let sum = aws_lc_rs::digest::digest(&aws_lc_rs::digest::SHA256, text.as_bytes());
    let sum: String = sum.as_ref().iter().map(|b| format!("{b:02x}")).collect();
    json!({
        "uri": uri(name),
        "frontmatter": frontmatter(text),
        "resources": [{ "uri": uri(name), "digest": format!("sha256:{sum}"), "size": text.len() }]
    })
}

/// skills/list
pub fn list(code: bool) -> Vec<Value> {
    offered(code).map(|(name, text)| entry(name, text)).collect()
}

/// skills/get
pub fn get(at: &str, code: bool) -> Option<Value> {
    find(at, code).map(|(name, text)| entry(name, text))
}

/// resources/list: the same files, as any resource.
pub fn resources(code: bool) -> Vec<Value> {
    offered(code).map(|(name, text)| json!({ "uri": uri(name), "name": name, "mimeType": "text/markdown", "size": text.len() })).collect()
}

/// resources/read
pub fn read(at: &str, code: bool) -> Option<Value> {
    find(at, code).map(|(_, text)| json!([{ "uri": at, "mimeType": "text/markdown", "text": text }]))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_skill_is_whole_and_says_when_to_use_it() {
        for (name, text) in TEXTS {
            let head = frontmatter(text);
            assert!(text.starts_with("---\n") && head["name"] == *name, "{name}");
            let what = head["description"].as_str().unwrap();
            // Read back by the agent's own YAML: plain, on one line, nothing it would take for more.
            assert!(what.contains("Use it") && what.len() < 1_024 && !what.contains(": ") && !what.contains(" #"), "{name}");
            assert_eq!(head.len(), 2, "{name}");
        }
        assert_eq!((list(true).len(), list(false).len()), (3, 2));
    }

    #[test]
    fn what_is_listed_is_what_is_read() {
        for s in list(true) {
            let at = s["uri"].as_str().unwrap();
            let read = read(at, true).unwrap();
            let text = read[0]["text"].as_str().unwrap();
            assert_eq!(s["resources"][0]["size"], text.len());
            assert_eq!(get(at, true).unwrap(), s);
            assert!(s["resources"][0]["digest"].as_str().unwrap().len() == "sha256:".len() + 64);
        }
        assert!(get("skill://other/SKILL.md", true).is_none() && read("file:///etc/hosts", true).is_none());
    }

    #[test]
    fn names_only_tools_there_are() {
        let known: Vec<String> = crate::mcp::tests::names();
        for (name, text) in TEXTS {
            for word in
                text.split('`').skip(1).step_by(2).filter(|w| w.contains('_') && w.chars().all(|c| c.is_ascii_lowercase() || c == '_'))
            {
                assert!(known.iter().any(|k| k == word) || word == "add_questions", "{name}: {word}");
            }
        }
    }
}
