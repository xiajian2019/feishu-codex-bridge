import { type ReactElement } from "react";
import { Link, useLocation } from "react-router";
import { HostProcesses } from "./HostProcesses.js";
import { HostDisk } from "./HostDisk.js";
import "./host-management.css";

export function HostManagement(): ReactElement {
  const location = useLocation();
  const disk = new URLSearchParams(location.search).get("tab") === "disk";
  return <>
    <div className="page-main host-management-heading">
      <h1 className="sr-only">主机管理</h1>
      <nav className="host-management-tabs" aria-label="主机管理">
        <Link to="/system-management/host" aria-current={!disk ? "page" : undefined}>进程管理</Link>
        <Link to="/system-management/host?tab=disk" aria-current={disk ? "page" : undefined}>磁盘管理</Link>
      </nav>
    </div>
    {disk ? <HostDisk /> : <HostProcesses />}
  </>;
}
