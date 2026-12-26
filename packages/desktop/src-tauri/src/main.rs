// No console window on Windows, once there is a build for it.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    nightmill_desktop::run()
}
