# 两个安装入口使用同一套信号与退出状态处理。
installer_traps() {
  trap 'installer_cleanup' EXIT
  trap 'installer_stop 129' HUP
  trap 'installer_stop 130' INT
  trap 'installer_stop 143' TERM
}

installer_stop() {
  trap '' HUP INT TERM
  if [ -n "${installer_child_pid:-}" ]; then
    kill -TERM "$installer_child_pid" 2>/dev/null || :
    wait "$installer_child_pid" 2>/dev/null || :
  fi
  exit "$1"
}

installer_run_child() {
  # 后台执行后由当前 shell 等待，以便收到信号时及时转发。保留用户的输入流。
  exec 9<&0
  "$@" <&9 9<&- &
  installer_child_pid=$!
  exec 9<&-
  installer_status=0
  wait "$installer_child_pid" || installer_status=$?
  installer_child_pid=
  return "$installer_status"
}
