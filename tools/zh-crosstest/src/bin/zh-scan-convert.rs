//! 將每行另做一次 s2twp，供儲存庫文字掃描比對。

use ferrous_opencc::{config::BuiltinConfig, OpenCC};
use std::io::{self, BufRead, BufWriter, Write};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let standard = OpenCC::from_config(BuiltinConfig::S2t)?;
    let taiwan = OpenCC::from_config(BuiltinConfig::S2twp)?;
    let mut output = BufWriter::new(io::stdout().lock());
    for line in io::stdin().lock().lines() {
        let line = line?;
        writeln!(output, "{}", standard.convert(&line))?;
        writeln!(output, "{}", taiwan.convert(&line).replace('\u{81fa}', "台"))?;
    }
    output.flush()?;
    Ok(())
}
