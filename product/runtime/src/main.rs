mod config;
mod proxy;
mod stock;

use std::{path::Path, process::ExitCode, sync::Arc};

use config::{read_pin, Config};
use proxy::Runtime;
use stock::Stock;
use tokio::net::TcpListener;

const APP: &str = "127.0.0.1:3773";
const LISTEN: &str = "127.0.0.1:8787";

#[tokio::main]
async fn main() -> ExitCode {
    match run().await {
        Ok(()) => ExitCode::SUCCESS,
        Err(message) => {
            eprintln!("t3-boat-runtime: {message}");
            ExitCode::FAILURE
        }
    }
}

async fn run() -> Result<(), &'static str> {
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    let usage = "usage: t3-boat-runtime {validate|discover} CONFIG | {verify|serve} CONFIG PIN";
    let [command, config_path, rest @ ..] = args.as_slice() else {
        return Err(usage);
    };
    let config = Config::read(Path::new(config_path))?;
    let stock = Stock::new(APP.parse().expect("fixed upstream address"));
    match (command.to_str(), rest) {
        (Some("validate"), []) => Ok(()),
        (Some("discover"), []) => {
            println!("{}", stock.wait(&config, None).await?);
            Ok(())
        }
        (Some("verify" | "serve"), [pin]) => {
            let pin = read_pin(Path::new(pin))?;
            stock.wait(&config, Some(&pin)).await?;
            if command == "serve" {
                let listener = TcpListener::bind(LISTEN)
                    .await
                    .map_err(|_| "cannot bind the runtime loopback port")?;
                sd_notify::notify(false, &[sd_notify::NotifyState::Ready])
                    .map_err(|_| "cannot notify the service manager")?;
                Arc::new(Runtime { config, stock, pin })
                    .serve(listener)
                    .await
                    .map_err(|_| "runtime listener failed")?;
            }
            Ok(())
        }
        _ => Err(usage),
    }
}
