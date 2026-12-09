use std::{env, fs, io, path::PathBuf, process::{Command, ExitCode}};

fn launch() -> io::Result<i32> {
    let executable = env::current_exe()?.canonicalize()?;
    let parent = executable.parent().ok_or_else(|| io::Error::other("Missing launcher parent"))?;
    #[cfg(target_os = "macos")]
    let root = parent.ancestors().nth(3).ok_or_else(|| io::Error::other("Invalid app bundle"))?;
    #[cfg(not(target_os = "macos"))]
    let root = parent;
    let app = root.join("App");
    let data = root.join("Data");
    let other = root.join("Other");
    for directory in [&app, &data, &other] {
        if !fs::symlink_metadata(directory)?.file_type().is_dir() {
            return Err(io::Error::other("Invalid package directory"));
        }
    }
    let entry = PathBuf::from(env!("PORTABLE_ENTRY"));
    if !entry.components().all(|part| matches!(part, std::path::Component::Normal(_))) {
        return Err(io::Error::other("Invalid relative entry"));
    }
    let entry = app.join(entry).canonicalize()?;
    if !entry.starts_with(app.canonicalize()?) || !entry.is_file() {
        return Err(io::Error::other("Invalid executable"));
    }
    let status = Command::new(entry)
        .current_dir(app)
        .env(env!("PORTABLE_DATA_VARIABLE"), data)
        .args(env::args_os().skip(1))
        .status()?;
    Ok(status.code().unwrap_or(1))
}

fn main() -> ExitCode {
    match launch() {
        Ok(code) => std::process::exit(code),
        Err(error) => {
            eprintln!("{error}");
            ExitCode::FAILURE
        }
    }
}
