//! probe DIR: asks for files that it may not have, in three ways, and for two that say nothing about rights.
use std::ffi::CString;

unsafe extern "C" {
    fn syscall(number: i64, ...) -> i64;
}

fn main() {
    let c = |path: &str| CString::new(path).unwrap();
    let here = -100i32; // AT_FDCWD
    let how = [0u64; 3];
    std::env::set_current_dir("/truth/open").unwrap();
    unsafe {
        syscall(2, c("/truth/locked/open").as_ptr(), 0);
        syscall(257, here, c("/truth/locked/openat").as_ptr(), 0);
        syscall(437, here, c("/truth/locked/openat2").as_ptr(), how.as_ptr(), 24usize);
        syscall(257, here, c("../locked/relative").as_ptr(), 0);
        syscall(257, here, c("/truth/open/not-there").as_ptr(), 0);
        syscall(257, here, c("/truth/open/fine").as_ptr(), 0);
    }
}
