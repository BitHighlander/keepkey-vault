// bench <dylib> <idle|confirm> <seconds> : CPU cost of one emulator, blank in-memory flash
#include <dlfcn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <stdint.h>
#include <sys/resource.h>
#include <mach/mach.h>
static double cpu(void){struct rusage r;getrusage(RUSAGE_SELF,&r);return r.ru_utime.tv_sec+r.ru_stime.tv_sec+(r.ru_utime.tv_usec+r.ru_stime.tv_usec)/1e6;}
int main(int c,char**v){
  void*h=dlopen(v[1],RTLD_NOW|RTLD_LOCAL); if(!h){puts(dlerror());return 1;}
  int(*init)(uint8_t*,size_t)=dlsym(h,"kkemu_init"),(*start)(void)=dlsym(h,"kkemu_start");
  int(*wr)(const uint8_t*,size_t,int)=dlsym(h,"kkemu_write"),(*rd)(uint8_t*,size_t,int)=dlsym(h,"kkemu_read"),(*pop)(uint8_t*)=dlsym(h,"kkemu_pop_frame");
  if(!start){puts("no kkemu_start");return 1;}
  uint8_t*f;posix_memalign((void**)&f,16384,1048576);memset(f,0xff,1048576);
  if(init(f,1048576)||start()){puts("init failed");return 1;}
  uint8_t b[64],fr[2048];int confirm=!strcmp(v[2],"confirm");
  usleep(500000);
  if(confirm){ // Ping{message:"hi",button_protection:true}, then ButtonAck; no decision
    uint8_t p[64]={0x3f,0x23,0x23,0,1,0,0,0,6,0x0a,2,'h','i',0x10,1};wr(p,64,0);
    int ok=0;for(int i=0;i<400&&!ok;i++){if(rd(b,64,0)>0)ok=(b[4]==26);else usleep(5000);}
    if(!ok){puts("no ButtonRequest");return 1;}
    uint8_t a[64]={0x3f,0x23,0x23,0,27};wr(a,64,0);usleep(200000);}
  double secs=atof(v[3]),t=cpu();int frames=0;
  for(int i=0;i<secs*15;i++){usleep(66667);while(pop(fr))frames++;}
  t=cpu()-t;
  task_vm_info_data_t m;mach_msg_type_number_t n=TASK_VM_INFO_COUNT;task_info(mach_task_self(),TASK_VM_INFO,(task_info_t)&m,&n);
  printf("%-8s cpu=%.1f%% of a core  footprint=%.1fMB  distinct frames=%d\n",v[2],100*t/secs,m.phys_footprint/1e6,frames);
  fflush(stdout);_exit(0);}
